//! Full and incremental capture ops.
use std::collections::{HashMap, HashSet};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::test_hooks::pause_at_hook;
use crate::util::{
    has_git_segment, is_safe_relative, now_ms, oid_ext, open_at, opt_s, require_utf8_git_path,
    require_utf8_path_bytes, s, stat_at, stat_file, store_owns_oid,
};
use crate::{BUDGET_MAX_FILE_BYTES, BUDGET_MAX_NEW_BLOB_BYTES, BUDGET_MAX_PATHS};
use crate::{
    FileIdentity, StoreMutationLock, StoreObjectTransaction, ensure_blob_budget,
    recover_store_transaction, write_blob,
};
use git2::{IndexEntry, Oid, Repository, StatusOptions};
use serde_json::{Value, json};

use super::binding::{
    AnchoredPath, BoundSourceRepository, CaptureRoot, open_store, preload_cached_blobs,
};
use super::hash::{apply_rewrite_hooks, hash_path, read_regular_file_hashed, rewrite_hooks};
use super::parent_delta::{
    ParentDelta, publish_parent_delta, remember_dirty_stats, reused_parent_state,
    try_parent_status_delta, verify_sparse_changes,
};
use super::refs::{commit_tree, fail_before_state_ref, update_state_ref};
use super::tree_cache::{cache_tree_map, collect_tree_map_cached};
use super::walk::git_blob_size_bounded;
use super::trees::{
    FlatEntry, apply_flat_delta, nested_from_flat, write_nested_tree, write_tree_delta,
};
use super::walk::{collect_tree_map, resolve_tree};

/// Enumerate the capture domain: tracked files plus untracked non-ignored
/// files. Matches `git ls-files -z` plus `ls-files --others
/// --exclude-standard` run in the capture root. Repo paths are relative to
/// the working directory; the capture root can be a subdirectory, so strip
/// the working-directory prefix and keep only paths under the root.
pub(crate) fn enumerate_domain(
    repo: &Repository,
    capture_prefix: Option<&str>,
) -> Result<(Vec<String>, HashMap<String, IndexEntry>), String> {
    let map_path = |path: String| -> Option<String> {
        match capture_prefix {
            Some(prefix) => path.strip_prefix(prefix).map(String::from),
            None => Some(path),
        }
    };
    let mut seen = HashSet::new();
    let mut paths = Vec::new();
    // Stage-0 index entries feed the stat-cache: an unchanged file reuses
    // the index blob instead of being read and hashed again.
    let mut index_entries: HashMap<String, IndexEntry> = HashMap::new();
    let index = repo.index().map_err(|e| e.to_string())?;
    for entry in index.iter() {
        let path = require_utf8_path_bytes(entry.path.clone(), "tracked")?;
        let Some(path) = map_path(path) else { continue };
        if has_git_segment(&path) {
            return Err(format!("nested repository in capture domain: {path}"));
        }
        // Stage 0 only: conflict stages must re-hash.
        if (entry.flags & 0x3000) >> 12 == 0 {
            index_entries.insert(path.clone(), entry);
        }
        if seen.insert(path.clone()) {
            paths.push(path);
        }
    }
    let statuses = repo
        .statuses(Some(
            &mut StatusOptions::new()
                .show(git2::StatusShow::Workdir)
                .include_untracked(true)
                .recurse_untracked_dirs(true),
        ))
        .map_err(|e| e.to_string())?;
    for status in statuses.iter() {
        if status.status().is_wt_new() {
            let path = require_utf8_git_path(status.path(), "untracked")?;
            let Some(path) = map_path(path) else { continue };
            if has_git_segment(&path) {
                return Err(format!("nested repository in capture domain: {path}"));
            }
            if seen.insert(path.clone()) {
                paths.push(path);
            }
        }
    }
    Ok((paths, index_entries))
}

/// The stat-cached blob for one unchanged working-tree path. Returns None
/// unless the descriptor-relative leaf metadata matches its stage-0 index
/// entry exactly. Callers must still copy the referenced blob into the store.
pub(crate) fn stat_cached_entry(
    st: FileIdentity,
    entry: &IndexEntry,
    max_file_bytes: u64,
    index_write: Option<std::time::SystemTime>,
) -> Option<(u32, Oid)> {
    let mode = entry.mode;
    if mode != 0o100644 && mode != 0o100755 && mode != 0o120000 {
        return None;
    }
    // Racy-git rule: a file modified at or after the last index write is
    // re-read even when every other stat field matches.
    if let Some(index_write) = index_write {
        let index_write = index_write.duration_since(UNIX_EPOCH).ok()?;
        let index_write = (
            index_write.as_secs() as i64,
            index_write.subsec_nanos() as i64,
        );
        if st.mtime >= index_write {
            return None;
        }
    }
    let entry_mtime = entry.mtime;
    let entry_ctime = entry.ctime;
    let stat_matches = st.dev == u64::from(entry.dev)
        && st.ino == u64::from(entry.ino)
        && st.len == u64::from(entry.file_size)
        && st.mtime.0 == i64::from(entry_mtime.seconds())
        && st.mtime.1 == i64::from(entry_mtime.nanoseconds())
        && st.ctime.0 == i64::from(entry_ctime.seconds())
        && st.ctime.1 == i64::from(entry_ctime.nanoseconds());
    if !stat_matches {
        return None;
    }
    if mode == 0o120000 {
        if !st.is_symlink() {
            return None;
        }
        return Some((0o120000, entry.id));
    }
    if !st.is_file() {
        return None;
    }
    if st.len > max_file_bytes {
        return None;
    }
    // An executable-bit change must re-hash so the tree records the mode.
    let live_mode = if st.mode & 0o111 != 0 {
        0o100755
    } else {
        0o100644
    };
    if live_mode != mode {
        return None;
    }
    Some((mode, entry.id))
}

pub(crate) fn op_capture(req: &Value) -> Result<Value, String> {
    let source_root = PathBuf::from(s(req, "sourceRoot")?);
    let head = opt_s(req, "head");
    let parent_commit = opt_s(req, "parentCommit");
    let capture_root = opt_s(req, "captureRoot")
        .map(PathBuf::from)
        .unwrap_or(source_root);
    let max_paths = req
        .pointer("/budget/maxPaths")
        .and_then(Value::as_u64)
        .unwrap_or(BUDGET_MAX_PATHS as u64) as usize;
    let max_file_bytes = req
        .pointer("/budget/maxFileBytes")
        .and_then(Value::as_u64)
        .unwrap_or(BUDGET_MAX_FILE_BYTES);
    let max_new_blob_bytes = req
        .pointer("/budget/maxNewBlobBytes")
        .and_then(Value::as_u64)
        .unwrap_or(BUDGET_MAX_NEW_BLOB_BYTES);

    // The store owns every object and ref. The source repo feeds only the
    // enumeration and the raw file bytes.
    let store_dir = PathBuf::from(s(req, "storeDir")?);
    let _mutation_lock = StoreMutationLock::acquire(&store_dir, req)?;
    let store = open_store(&store_dir, req)?;
    recover_store_transaction(&store_dir, &store)?;
    let capture_fs = CaptureRoot::open(&capture_root)?;
    pause_at_hook(req, "pauseAfterCaptureRootOpen")?;
    let capture_git_dir = opt_s(req, "captureGitDir")
        .or_else(|| opt_s(req, "sourceGitDir"))
        .ok_or("full capture requires a source Git directory")?;
    let source = BoundSourceRepository::open(
        req,
        &capture_fs,
        Path::new(&capture_git_dir),
        store.object_format(),
    )?;
    let parent_oid = parent_commit
        .as_deref()
        .map(|p| oid_ext(&store, p))
        .transpose()?;
    // Resolve the parent before publishing the first object. A syntactically
    // valid but unavailable parent must not become a late capture failure.
    let parent_commits: Vec<git2::Commit<'_>> = parent_oid
        .map(|oid| store.find_commit(oid).map_err(|e| e.to_string()))
        .transpose()?
        .into_iter()
        .collect();
    // Run start passes the indexed snapshot as parent. Status names the
    // delta; the full walk below is the initial index and the rewrite-hook seam.
    let parent_snapshot = match (parent_oid, parent_commit.as_deref()) {
        (Some(oid), Some(commit)) => {
            let tree = resolve_tree(&store, oid)?;
            Some((
                commit.to_string(),
                tree,
                collect_tree_map_cached(&store, tree)?,
            ))
        }
        _ => None,
    };
    let hooks = rewrite_hooks(req, "/hooks/beforeRead")?;
    let cache_hooks = rewrite_hooks(req, "/hooks/afterCache")?;
    if hooks.is_empty() && cache_hooks.is_empty() {
        if let Some((commit, parent_tree, parent_map)) = &parent_snapshot {
            return try_parent_status_delta(ParentDelta {
                req,
                store_dir: &store_dir,
                store: &store,
                source: &source,
                capture_fs: &capture_fs,
                head: &head,
                parent_commit_value: &parent_commit,
                parent_commit: commit,
                parent_tree: *parent_tree,
                parent_map: parent_map.as_ref(),
                parents: &parent_commits,
                max_paths,
                max_file_bytes,
                max_new_blob_bytes,
            });
        }
    }

    source.verify(&capture_fs)?;
    let paths_and_index = enumerate_domain(&source.repo, source.capture_prefix.as_deref())?;
    source.verify(&capture_fs)?;
    let paths = paths_and_index.0;
    let index_entries = paths_and_index.1;
    if paths.len() > max_paths {
        return Err(format!(
            "capture exceeds the {max_paths} path budget ({} paths)",
            paths.len()
        ));
    }

    // Racy-git baseline: the index write time. Files modified at or after
    // it are re-read even when their other stat fields match.
    let index_write = source.index_write_time()?;

    // Resolve the capture domain through the trusted root descriptor before
    // loading any source object.  The resulting descriptors are consumed by
    // the working-tree pass below, so a later root/ancestor swap cannot make
    // a Git path set point at different file bytes.
    let mut resolved_paths: Vec<(String, Option<AnchoredPath>, Option<(u32, Oid)>, bool)> =
        Vec::with_capacity(paths.len());
    let mut cached_oids = HashSet::new();
    for rel_path in &paths {
        let Some(path) = capture_fs.resolve(rel_path)? else {
            resolved_paths.push((rel_path.clone(), None, None, false));
            continue;
        };
        // The test seam rewrites files mid-read; bypass the stat-cache so
        // its verification semantics stay intact.
        let cached = if hooks.is_empty() {
            index_entries.get(rel_path).and_then(|entry| {
                stat_cached_entry(path.identity, entry, max_file_bytes, index_write)
            })
        } else {
            None
        };
        // After-cache hooks rewrite an approved leaf and then restat it.
        // They have to see the preloaded blob path, so parent reuse stays
        // off while any of those hooks are installed.
        let mut reuse_parent = false;
        if let Some((mode, oid)) = cached {
            let matches_parent = cache_hooks.is_empty()
                && parent_snapshot
                    .as_ref()
                    .is_some_and(|(_, _, map)| map.get(rel_path) == Some(&(mode, oid)));
            if matches_parent {
                reuse_parent = true;
            } else {
                cached_oids.insert(oid);
            }
        }
        resolved_paths.push((rel_path.clone(), Some(path), cached, reuse_parent));
    }
    source.verify(&capture_fs)?;
    if let Some((commit, parent_tree, parent_map)) = &parent_snapshot {
        let full_reuse = resolved_paths.len() == parent_map.len()
            && resolved_paths
                .iter()
                .all(|(_, path, _, reuse)| path.is_some() && *reuse);
        if full_reuse {
            for (rel_path, path, _, _) in &resolved_paths {
                let Some(path) = path.as_ref() else {
                    return Err("full parent reuse left a capture path unresolved".to_string());
                };
                let after = stat_at(path.parent.as_raw_fd(), &path.leaf)
                    .map_err(|_| format!("file vanished while captured: {rel_path}"))?;
                if path.identity != after {
                    return Err(format!("file changed while captured: {rel_path}"));
                }
            }
            source.verify(&capture_fs)?;
            return Ok(reused_parent_state(
                commit,
                *parent_tree,
                &head,
                parent_map.len(),
            ));
        }
    }
    // Blobs the store already owns need no source read, rehash, or copy:
    // the stat cache already ties the live file to the index oid, and the
    // tree can reference the owned oid directly. Only preload the remainder.
    // After-cache hooks rewrite the worktree, so keep those on the slow path.
    let skip_preload = cache_hooks.is_empty();
    let mut owned_oids: HashSet<Oid> = HashSet::new();
    let mut preload_oids: HashSet<Oid> = HashSet::new();
    if skip_preload {
        for oid in cached_oids {
            if store_owns_oid(&store, oid) {
                owned_oids.insert(oid);
            } else {
                preload_oids.insert(oid);
            }
        }
    } else {
        preload_oids = cached_oids;
    }
    let cached_blobs = preload_cached_blobs(&source, &capture_fs, &preload_oids, &store)?;
    source.verify(&capture_fs)?;

    // No source Git operation occurs after this point.  Delay transaction
    // creation until all identity-bound enumeration and ODB reads succeed so
    // a rejected binding leaves the prior store refs and evidence untouched.
    let mut object_transaction = StoreObjectTransaction::new(&store_dir, req);

    let mut flat: HashMap<String, FlatEntry> = HashMap::new();
    let mut new_blob_bytes = 0u64;
    let mut dirty_stats: HashMap<String, (FileIdentity, u32, Oid)> = HashMap::new();
    const PARALLEL_HASH_BATCH_MAX_FILES: usize = 32;
    const PARALLEL_HASH_MAX_FILE_BYTES: u64 = 1024 * 1024;
    let parallel_workers = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .clamp(1, 4);
    let store_format = store.object_format();
    let mut iter = resolved_paths.into_iter().peekable();
    while let Some((rel_path, path, cached, reuse_parent)) = iter.next() {
        let Some(path) = path else {
            continue;
        };
        if !reuse_parent
            && cached.is_none()
            && hooks.is_empty()
            && parallel_workers > 1
            && path.identity.is_file()
            && path.identity.len <= PARALLEL_HASH_MAX_FILE_BYTES.min(max_file_bytes)
        {
            let mut batch = vec![(rel_path, path)];
            while batch.len() < PARALLEL_HASH_BATCH_MAX_FILES {
                let can_batch = iter.peek().is_some_and(|(_, next_path, next_cached, next_reuse)| {
                    !*next_reuse
                        && next_cached.is_none()
                        && next_path.as_ref().is_some_and(|p| {
                            p.identity.is_file()
                                && p.identity.len <= PARALLEL_HASH_MAX_FILE_BYTES.min(max_file_bytes)
                        })
                });
                if !can_batch {
                    break;
                }
                let (next_rel, next_path, _, _) = iter.next().expect("peeked element");
                batch.push((next_rel, next_path.expect("peeked file")));
            }
            if batch.len() >= 4 {
                let mut results: Vec<Option<Result<(u32, Oid, Vec<u8>), String>>> =
                    (0..batch.len()).map(|_| None).collect();
                let worker_count = parallel_workers.min(batch.len());
                let chunk_size = batch.len().div_ceil(worker_count);
                std::thread::scope(|scope| {
                    let batch_ref = &batch;
                    let capture_fs_ref = &capture_fs;
                    let hooks_ref = &hooks;
                    for (worker_id, result_chunk) in results.chunks_mut(chunk_size).enumerate() {
                        let start = worker_id * chunk_size;
                        scope.spawn(move || {
                            for (offset, slot) in result_chunk.iter_mut().enumerate() {
                                let (_, item_path) = &batch_ref[start + offset];
                                *slot = Some(read_regular_file_hashed(
                                    store_format,
                                    capture_fs_ref,
                                    item_path,
                                    max_file_bytes,
                                    hooks_ref,
                                ));
                            }
                        });
                    }
                });
                for ((item_rel, item_path), outcome) in batch.into_iter().zip(results) {
                    let (mode, oid, bytes) = outcome.expect("worker populated batch slot")?;
                    let (written_oid, new_bytes) = write_blob(
                        &mut object_transaction,
                        &store,
                        &bytes,
                        new_blob_bytes,
                        max_new_blob_bytes,
                        Some(oid),
                    )?;
                    new_blob_bytes = new_blob_bytes
                        .checked_add(new_bytes)
                        .ok_or("new-blob byte accounting overflow")?;
                    dirty_stats.insert(item_rel.clone(), (item_path.identity, mode, written_oid));
                    flat.insert(item_rel, (mode, written_oid));
                }
                continue;
            }
            for (item_rel, item_path) in batch {
                let item_identity = item_path.identity;
                if let Some((mode, oid, new_bytes)) = hash_path(
                    &mut object_transaction,
                    &store,
                    &capture_fs,
                    item_path,
                    max_file_bytes,
                    new_blob_bytes,
                    max_new_blob_bytes,
                    &hooks,
                )? {
                    new_blob_bytes = new_blob_bytes
                        .checked_add(new_bytes)
                        .ok_or("new-blob byte accounting overflow")?;
                    dirty_stats.insert(item_rel.clone(), (item_identity, mode, oid));
                    flat.insert(item_rel, (mode, oid));
                }
            }
            continue;
        }
        let identity = path.identity;
        let hashed = cached.is_none();
        let captured = if reuse_parent {
            let Some((mode, oid)) = cached else {
                return Err(format!(
                    "parent reuse is missing a stat-cached oid for {rel_path}"
                ));
            };
            let after = stat_at(path.parent.as_raw_fd(), &path.leaf)
                .map_err(|_| format!("file vanished while captured: {rel_path}"))?;
            if path.identity != after {
                return Err(format!("file changed while captured: {rel_path}"));
            }
            Some((mode, oid, 0u64))
        } else {
            match cached {
                Some((mode, oid)) => {
                    if owned_oids.contains(&oid) {
                        let owned_len = git_blob_size_bounded(
                            &store,
                            oid,
                            max_file_bytes,
                            &format!("cached store blob {rel_path}"),
                        )?;
                        if owned_len != path.identity.len {
                            return Err(format!(
                                "cached store blob {oid} size {owned_len} does not match live/index size {} for {rel_path}",
                                path.identity.len
                            ));
                        }
                        let after = stat_at(path.parent.as_raw_fd(), &path.leaf)
                            .map_err(|_| format!("file vanished while captured: {rel_path}"))?;
                        if path.identity != after {
                            return Err(format!("file changed while captured: {rel_path}"));
                        }
                        Some((mode, oid, 0u64))
                    } else {
                        let blob = cached_blobs
                            .get(&oid)
                            .ok_or_else(|| format!("cached source blob {oid} was not preloaded"))?;
                        let cached_len = u64::try_from(blob.len())
                            .map_err(|_| format!("cached source blob {oid} size does not fit u64"))?;
                        if cached_len != path.identity.len {
                            return Err(format!(
                                "cached source blob {oid} size {cached_len} does not match live/index size {} for {rel_path}",
                                path.identity.len
                            ));
                        }
                        if cached_len > max_file_bytes {
                            return Err(format!(
                                "cached source blob {oid} exceeds the {max_file_bytes} file byte budget"
                            ));
                        }
                        ensure_blob_budget(
                            &object_transaction,
                            &store,
                            oid,
                            cached_len,
                            new_blob_bytes,
                            max_new_blob_bytes,
                        )?;
                        apply_rewrite_hooks(&path, &cache_hooks, None)?;
                        let (owned_oid, new_bytes) = write_blob(
                            &mut object_transaction,
                            &store,
                            blob,
                            new_blob_bytes,
                            max_new_blob_bytes,
                            Some(oid),
                        )?;
                        if owned_oid != oid {
                            return Err(format!(
                                "cached source blob oid mismatch: expected {oid}, wrote {owned_oid}"
                            ));
                        }
                        let after = stat_at(path.parent.as_raw_fd(), &path.leaf)
                            .map_err(|_| format!("file vanished while captured: {rel_path}"))?;
                        if path.identity != after {
                            return Err(format!("file changed while captured: {rel_path}"));
                        }
                        Some((mode, owned_oid, new_bytes))
                    }
                }
                None => hash_path(
                    &mut object_transaction,
                    &store,
                    &capture_fs,
                    path,
                    max_file_bytes,
                    new_blob_bytes,
                    max_new_blob_bytes,
                    &hooks,
                )?,
            }
        };
        if let Some((mode, oid, new_bytes)) = captured {
            new_blob_bytes = new_blob_bytes
                .checked_add(new_bytes)
                .ok_or("new-blob byte accounting overflow")?;
            if hashed {
                dirty_stats.insert(rel_path.clone(), (identity, mode, oid));
            }
            flat.insert(rel_path, (mode, oid));
        }
    }
    source.verify(&capture_fs)?;

    if let Some((commit, parent_tree, parent_map)) = &parent_snapshot {
        if &flat == parent_map.as_ref() {
            remember_dirty_stats(&store_dir, &store, commit, &dirty_stats);
            return Ok(reused_parent_state(commit, *parent_tree, &head, flat.len()));
        }
        let response = publish_parent_delta(
            req,
            &mut object_transaction,
            &store,
            *parent_tree,
            parent_map.as_ref(),
            &flat,
            &parent_commits,
            new_blob_bytes,
            &head,
            &parent_commit,
        )?;
        if let Some(id) = response.pointer("/state/commit").and_then(Value::as_str) {
            remember_dirty_stats(&store_dir, &store, id, &dirty_stats);
        }
        return Ok(response);
    }

    let tree = write_nested_tree(
        &mut object_transaction,
        &store,
        &mut nested_from_flat(&flat)?,
    )?;
    object_transaction.flush(&store)?;
    // Read the tree back and verify every captured entry before the state ref
    // becomes durable. Any failure still rolls back request-created blobs.
    let seen = collect_tree_map(&store, tree)?;
    verify_expected(&seen, &flat, true)?;
    let commit = commit_tree(
        &mut object_transaction,
        &store,
        tree,
        &parent_commits,
        "termina source state",
    )?;
    object_transaction.flush(&store)?;
    pause_at_hook(req, "pauseBeforeStateRef")?;
    fail_before_state_ref(req)?;
    update_state_ref(&mut object_transaction, &store, commit, req)?;
    pause_at_hook(req, "pauseAfterStateRef")?;
    object_transaction.commit()?;
    cache_tree_map(tree, std::sync::Arc::new(flat.clone()));
    remember_dirty_stats(&store_dir, &store, &commit.to_string(), &dirty_stats);

    Ok(json!({
        "state": {
            "commit": commit.to_string(),
            "tree": tree.to_string(),
            "head": head,
            "pathCount": flat.len(),
            "newBlobBytes": new_blob_bytes,
            "parentCommit": parent_commit,
            "ts": now_ms(),
        }
    }))
}

/// Verify every expected entry matches the written tree. When `exact` is
/// true, the tree must contain exactly the expected entries.
fn verify_expected(
    seen: &HashMap<String, FlatEntry>,
    expected: &HashMap<String, FlatEntry>,
    exact: bool,
) -> Result<(), String> {
    if exact && seen.len() != expected.len() {
        return Err(format!(
            "tree verification size mismatch: {} vs {}",
            seen.len(),
            expected.len()
        ));
    }
    for (path, exp) in expected {
        match seen.get(path) {
            Some((mode, oid)) if *mode == exp.0 && *oid == exp.1 => {}
            _ => return Err(format!("tree verification mismatch for {path}")),
        }
    }
    Ok(())
}

pub(crate) fn op_capture_incremental(req: &Value) -> Result<Value, String> {
    let source_root = PathBuf::from(s(req, "sourceRoot")?);
    let parent_commit = s(req, "parentCommit")?;
    let capture_root = opt_s(req, "captureRoot")
        .map(PathBuf::from)
        .unwrap_or(source_root);
    let max_file_bytes = req
        .pointer("/budget/maxFileBytes")
        .and_then(Value::as_u64)
        .unwrap_or(BUDGET_MAX_FILE_BYTES);
    let max_new_blob_bytes = req
        .pointer("/budget/maxNewBlobBytes")
        .and_then(Value::as_u64)
        .unwrap_or(BUDGET_MAX_NEW_BLOB_BYTES);
    let max_paths = req
        .pointer("/budget/maxPaths")
        .and_then(Value::as_u64)
        .unwrap_or(BUDGET_MAX_PATHS as u64) as usize;
    let hints = json_string_list(req, "hints")?;
    let reconcile = json_reconcile_list(req)?;

    // The store owns every object and ref. The delta comes from the hints
    // and the reconcile map; no source enumeration is needed.
    let store_dir = PathBuf::from(s(req, "storeDir")?);
    let _mutation_lock = StoreMutationLock::acquire(&store_dir, req)?;
    let store = open_store(&store_dir, req)?;
    recover_store_transaction(&store_dir, &store)?;
    let mut object_transaction = StoreObjectTransaction::new(&store_dir, req);
    let capture_fs = CaptureRoot::open(&capture_root)?;
    let hooks = rewrite_hooks(req, "/hooks/beforeRead")?;
    let parent_oid = oid_ext(&store, &parent_commit)?;
    let parent_commit_obj = store.find_commit(parent_oid).map_err(|e| e.to_string())?;
    let parent_tree = resolve_tree(&store, parent_oid)?;
    let parent_arc = collect_tree_map_cached(&store, parent_tree)?;
    let parent_flat = (*parent_arc).clone();

    // The changed set: hints plus reconciled cache entries whose blob
    // differs from the parent tree.
    let mut changed: HashSet<String> = HashSet::new();
    for hint in &hints {
        // A nested repository path must never enter the tree: apply-state
        // would write into the target's own Git directory. Unsafe hints
        // are a caller bug — fail loudly instead of skipping the file.
        require_safe_capture_path(hint)?;
        changed.insert(hint.clone());
    }
    for (rel_path, oid_hex) in &reconcile {
        require_safe_capture_path(rel_path)?;
        // The watcher precomputed this blob oid from the cached content.
        // A malformed oid is a caller bug: fail loudly instead of silently
        // skipping the safety net. Validate against the store's object
        // format before the domain lookup so bad input never slips
        // through on an unknown path.
        let reconciled = oid_ext(&store, oid_hex)
            .map_err(|_| format!("reconcile oid is invalid for {rel_path}"))?;
        match parent_flat.get(rel_path) {
            Some((_, parent_oid)) if reconciled == *parent_oid => {}
            // Absent from the parent tree is a new file, not "out of domain".
            Some(_) | None => {
                changed.insert(rel_path.clone());
            }
        }
    }
    if changed.len() > max_paths {
        return Err(format!(
            "capture exceeds the {max_paths} path budget ({} paths)",
            changed.len()
        ));
    }
    if changed.is_empty() {
        return Ok(json!({
            "state": {
                "commit": parent_commit,
                "tree": parent_tree.to_string(),
                "head": null,
                "pathCount": 0,
                "newBlobBytes": 0,
                "parentCommit": parent_commit,
                "ts": now_ms(),
            }
        }));
    }

    // Seed the flat map from the parent tree, then apply the delta. The
    // delta also drives the tree writer below: only the ancestors of a
    // change are rewritten, untouched directories keep their objects.
    let mut flat = parent_flat;
    let mut expected: HashMap<String, FlatEntry> = HashMap::new();
    let mut changed_entries: HashMap<String, Option<FlatEntry>> =
        HashMap::with_capacity(changed.len());
    let mut new_blob_bytes = 0u64;
    for rel_path in changed.iter() {
        let Some(path) = capture_fs.resolve(rel_path)? else {
            changed_entries.insert(rel_path.clone(), None);
            continue;
        };
        // A directory hint is not a file deletion. Recording `None` here
        // drops the parent tree entry and every child with it. Watcher
        // hints are files; agent tool-path hints can name directories.
        // File→empty-dir has no parent subtree, so it still records a
        // deletion (Git trees do not store empty directories).
        if path.identity.is_dir() {
            let prefix = format!("{rel_path}/");
            let parent_has_subtree = parent_arc.keys().any(|path| path.starts_with(&prefix));
            let child_hinted = changed.iter().any(|path| path.starts_with(&prefix));
            if parent_has_subtree && !child_hinted {
                return Err(format!("capture hint names a directory: {rel_path}"));
            }
            if !child_hinted {
                let directory = open_at(
                    path.parent.as_raw_fd(),
                    &path.leaf,
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
                .map_err(|error| format!("open hinted directory {rel_path} failed: {error}"))?;
                let empty = crate::promote_fs::promotion_directory_is_empty(directory.as_raw_fd())?;
                let opened = stat_file(&directory)
                    .map_err(|error| format!("stat hinted directory {rel_path} failed: {error}"))?;
                let current = stat_at(path.parent.as_raw_fd(), &path.leaf).map_err(|error| {
                    format!("stat hinted directory path {rel_path} failed: {error}")
                })?;
                if opened != path.identity || current != opened {
                    return Err(format!(
                        "hinted directory changed while checking: {rel_path}"
                    ));
                }
                if !empty {
                    return Err(format!(
                        "capture hint names a non-empty directory without child hints: {rel_path}"
                    ));
                }
            }
            if flat.contains_key(rel_path) {
                changed_entries.insert(rel_path.clone(), None);
            }
            continue;
        }
        match hash_path(
            &mut object_transaction,
            &store,
            &capture_fs,
            path,
            max_file_bytes,
            new_blob_bytes,
            max_new_blob_bytes,
            &hooks,
        )? {
            Some((mode, oid, new_bytes)) => {
                new_blob_bytes = new_blob_bytes
                    .checked_add(new_bytes)
                    .ok_or("new-blob byte accounting overflow")?;
                expected.insert(rel_path.clone(), (mode, oid));
                changed_entries.insert(rel_path.clone(), Some((mode, oid)));
            }
            None => {
                // The path is gone or is a gitlink: drop it from the tree.
                changed_entries.insert(rel_path.clone(), None);
            }
        }
    }
    apply_flat_delta(&mut flat, &changed_entries);
    let tree = match write_tree_delta(
        &mut object_transaction,
        &store,
        parent_tree,
        &changed_entries,
    )? {
        Some(oid) => oid,
        None => write_nested_tree(&mut object_transaction, &store, &mut HashMap::new())?,
    };
    object_transaction.flush(&store)?;
    verify_sparse_changes(&store, tree, &expected, &changed_entries)?;
    // An unchanged tree must carry the unchanged map. Caching a changed flat
    // map under the parent tree oid would poison later incremental work.
    if tree == parent_tree && flat != *parent_arc {
        return Err("incremental capture tree does not match its flat map".to_string());
    }
    let commit = commit_tree(
        &mut object_transaction,
        &store,
        tree,
        &[parent_commit_obj],
        "termina source state",
    )?;
    object_transaction.flush(&store)?;
    pause_at_hook(req, "pauseBeforeStateRef")?;
    fail_before_state_ref(req)?;
    update_state_ref(&mut object_transaction, &store, commit, req)?;
    pause_at_hook(req, "pauseAfterStateRef")?;
    object_transaction.commit()?;
    cache_tree_map(tree, std::sync::Arc::new(flat));

    Ok(json!({
        "state": {
            "commit": commit.to_string(),
            "tree": tree.to_string(),
            "head": null,
            "pathCount": expected.len(),
            "newBlobBytes": new_blob_bytes,
            "parentCommit": parent_commit,
            "ts": now_ms(),
        }
    }))
}

fn require_safe_capture_path(path: &str) -> Result<(), String> {
    if !is_safe_relative(path) || has_git_segment(path) {
        return Err(format!("unsafe capture hint: {path}"));
    }
    Ok(())
}

fn json_string_list(req: &Value, key: &str) -> Result<Vec<String>, String> {
    let Some(value) = req.get(key) else {
        return Ok(Vec::new());
    };
    let array = value
        .as_array()
        .ok_or_else(|| format!("{key} must be an array"))?;
    let mut out = Vec::with_capacity(array.len());
    for (i, item) in array.iter().enumerate() {
        let text = item
            .as_str()
            .ok_or_else(|| format!("{key}[{i}] must be a string"))?;
        out.push(text.to_string());
    }
    Ok(out)
}

fn json_reconcile_list(req: &Value) -> Result<Vec<(String, String)>, String> {
    let Some(value) = req.get("reconcile") else {
        return Ok(Vec::new());
    };
    let array = value
        .as_array()
        .ok_or_else(|| "reconcile must be an array".to_string())?;
    let mut out = Vec::with_capacity(array.len());
    for (i, item) in array.iter().enumerate() {
        let rel = item
            .get("relPath")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("reconcile[{i}] relPath is missing"))?;
        let oid = item
            .get("oid")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("reconcile[{i}] oid is missing"))?;
        out.push((rel.to_string(), oid.to_string()));
    }
    Ok(out)
}
