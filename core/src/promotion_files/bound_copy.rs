//! Promotion-bound copies: files and trees.
use std::io::Read;
use std::os::fd::AsRawFd;

use serde_json::{Value, json};

use crate::copy::{
    CopyDurability, PromotionCopyBudget, promotion_copy_tree_contents, promotion_leaf_result,
};
use crate::promote_fs::{
    PromotionExpectedState, PromotionIdentity, PromotionObservedLeaf, PromotionObservedState,
    issue_promotion_root_capability, observe_promotion_leaf, open_promotion_bound_root,
    open_promotion_parent, parse_promotion_expected, promotion_components_for,
    promotion_directory_identity_matches,
    promotion_directory_is_empty, promotion_expected_matches, promotion_identity_from_value,
    promotion_mkdir_at, promotion_path_with_components, promotion_set_mode,
    promotion_sha256_hex, promotion_test_pause, promotion_write_all,
};
use crate::util::{missing_path, open_at, open_at_mode, s, stat_at, stat_file};
use crate::{
    BUDGET_MAX_FILE_BYTES, PROMOTION_COPY_TREE_MAX_BYTES, PROMOTION_COPY_TREE_MAX_ENTRIES,
    PROMOTION_COPY_TREE_MAX_WORK_BYTES,
};

pub(crate) fn op_promotion_bound_copy_file(req: &Value) -> Result<Value, String> {
    let (source_root, _source_root_identity, _source_capability) = open_promotion_bound_root(
        req,
        "sourceRoot",
        "sourceRootIdentity",
        "sourceRootCapability",
    )?;
    let source_components = promotion_components_for(req, "sourceComponents")?;
    let source_parent = open_promotion_parent(&source_root, &source_components, "copy source")?;
    let source_parent_identity = promotion_identity_from_value(
        req.get("sourceParentIdentity")
            .ok_or("missing sourceParentIdentity")?,
        "sourceParentIdentity",
    )?;
    promotion_directory_identity_matches(
        &source_parent,
        source_parent_identity,
        "copy source parent",
    )?;
    let source_expected = parse_promotion_expected(
        req.get("expectedSource").ok_or("missing expectedSource")?,
        "expectedSource",
    )?;

    let (destination_root, _destination_root_identity, _destination_capability) =
        open_promotion_bound_root(
            req,
            "destinationRoot",
            "destinationRootIdentity",
            "destinationRootCapability",
        )?;
    let destination_components = promotion_components_for(req, "destinationComponents")?;
    let destination_parent = open_promotion_parent(
        &destination_root,
        &destination_components,
        "copy destination",
    )?;
    let destination_parent_identity = promotion_identity_from_value(
        req.get("destinationParentIdentity")
            .ok_or("missing destinationParentIdentity")?,
        "destinationParentIdentity",
    )?;
    promotion_directory_identity_matches(
        &destination_parent,
        destination_parent_identity,
        "copy destination parent",
    )?;
    promotion_test_pause(req, "promotion-copy-roots-open")?;
    // Invariant: promotion_components_for rejects empty arrays.
    let (_, source_name) = source_components
        .last()
        .expect("non-empty source components");
    let (_, destination_name) = destination_components
        .last()
        .expect("non-empty destination components");
    let observed_source = observe_promotion_leaf(source_parent.as_raw_fd(), source_name)?;
    if !promotion_expected_matches(&source_expected, observed_source.as_ref()) {
        return Err("promotion copy source changed before reading".to_string());
    }
    promotion_test_pause(req, "promotion-copy-source-observed")?;
    let source_file = open_at(
        source_parent.as_raw_fd(),
        source_name,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
    )
    .map_err(|error| format!("open promotion copy source failed: {error}"))?;
    let source_stat = stat_file(&source_file)
        .map_err(|error| format!("fstat promotion copy source failed: {error}"))?;
    if !source_stat.is_file()
        || source_stat.dev != source_expected.identity.dev
        || source_stat.ino != source_expected.identity.ino
    {
        return Err("promotion copy source identity changed while opening".to_string());
    }
    let read_limit = BUDGET_MAX_FILE_BYTES
        .checked_add(1)
        .ok_or("promotion copy budget overflow")?;
    let mut bytes = Vec::new();
    (&source_file)
        .take(read_limit)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("read promotion copy source failed: {error}"))?;
    if bytes.len() as u64 > BUDGET_MAX_FILE_BYTES {
        return Err("promotion copy source exceeds the file budget".to_string());
    }
    if !matches!(source_expected.state, PromotionExpectedState::File { .. }) {
        return Err("promotion copy source is not a regular file".to_string());
    }
    let after_source = stat_file(&source_file)
        .map_err(|error| format!("fstat promotion copy source failed: {error}"))?;
    if after_source != source_stat
        || promotion_sha256_hex(&bytes)
            != match &source_expected.state {
                PromotionExpectedState::File { sha256, .. } => sha256.clone(),
                PromotionExpectedState::Symlink { .. } => String::new(),
            }
    {
        return Err("promotion copy source changed while reading".to_string());
    }
    if stat_at(source_parent.as_raw_fd(), source_name)
        .map_err(|error| format!("stat promotion copy source failed: {error}"))?
        != source_stat
    {
        return Err("promotion copy source name changed while reading".to_string());
    }
    if stat_at(destination_parent.as_raw_fd(), destination_name).is_ok() {
        return Err("promotion copy destination is occupied".to_string());
    }
    let mut destination_file = open_at_mode(
        destination_parent.as_raw_fd(),
        destination_name,
        libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        0o600,
    )
    .map_err(|error| format!("create promotion copy destination failed: {error}"))?;
    promotion_write_all(&mut destination_file, &bytes, "copy destination")?;
    let mode = match source_expected.state {
        PromotionExpectedState::File { mode, .. } => mode,
        PromotionExpectedState::Symlink { .. } => 0o600,
    };
    promotion_set_mode(&destination_file, mode, "copy destination")?;
    destination_file
        .sync_all()
        .map_err(|error| format!("sync promotion copy destination failed: {error}"))?;
    let destination_stat = stat_file(&destination_file)
        .map_err(|error| format!("fstat promotion copy destination failed: {error}"))?;
    let destination_path_stat = stat_at(destination_parent.as_raw_fd(), destination_name)
        .map_err(|error| format!("stat promotion copy destination failed: {error}"))?;
    if destination_stat != destination_path_stat || !destination_stat.is_file() {
        return Err(
            "promotion copy destination changed while writing; evidence retained".to_string(),
        );
    }
    source_parent
        .sync_all()
        .map_err(|error| format!("sync promotion copy source parent failed: {error}"))?;
    destination_parent
        .sync_all()
        .map_err(|error| format!("sync promotion copy destination parent failed: {error}"))?;
    // Do not re-open the destination by pathname for the returned evidence.
    // The descriptor remains the authority for the bytes and identity that
    // were copied; the final name check only proves it still names that fd.
    promotion_test_pause(req, "promotion-copy-final-observe")?;
    let final_descriptor = stat_file(&destination_file)
        .map_err(|error| format!("fstat promotion copy destination failed: {error}"))?;
    let final_path = stat_at(destination_parent.as_raw_fd(), destination_name)
        .map_err(|error| format!("stat promotion copy destination failed: {error}"))?;
    if final_descriptor != destination_stat
        || final_path != final_descriptor
        || !final_descriptor.is_file()
        || final_descriptor.len != bytes.len() as u64
    {
        return Err(
            "promotion copy destination changed during final observation; evidence retained"
                .to_string(),
        );
    }
    let observed = PromotionObservedLeaf {
        identity: PromotionIdentity {
            dev: final_descriptor.dev,
            ino: final_descriptor.ino,
        },
        state: PromotionObservedState::File {
            mode: final_descriptor.mode & 0o777,
            size: bytes.len() as u64,
            sha256: promotion_sha256_hex(&bytes),
        },
    };
    Ok(json!({ "result": { "leaf": promotion_leaf_result(&observed) } }))
}

/// Copy a complete directory tree between two already-bound roots.  The
/// destination must be empty; callers allocate it first and retain its
/// capability for the lifetime of the comparison.  Partial output is left in
/// place on failure so the owner can retain or remove it only after an
/// identity-bound teardown decision.
pub(crate) fn op_promotion_bound_copy_tree(req: &Value) -> Result<Value, String> {
    let (source_root, _source_identity, _source_capability) = open_promotion_bound_root(
        req,
        "sourceRoot",
        "sourceRootIdentity",
        "sourceRootCapability",
    )?;
    let (destination_root, _destination_identity, _destination_capability) =
        open_promotion_bound_root(
            req,
            "destinationRoot",
            "destinationRootIdentity",
            "destinationRootCapability",
        )?;
    promotion_test_pause(req, "promotion-copy-tree-roots-open")?;
    if !promotion_directory_is_empty(destination_root.as_raw_fd())? {
        return Err("promotion tree destination is not empty".to_string());
    }
    let max_bytes = req
        .get("maxBytes")
        .and_then(Value::as_u64)
        .unwrap_or(PROMOTION_COPY_TREE_MAX_BYTES);
    if max_bytes == 0 || max_bytes > PROMOTION_COPY_TREE_MAX_BYTES {
        return Err("promotion tree copy maxBytes exceeds its native budget".to_string());
    }
    let max_work_bytes = req
        .get("maxWorkBytes")
        .and_then(Value::as_u64)
        .unwrap_or(PROMOTION_COPY_TREE_MAX_WORK_BYTES);
    if max_work_bytes == 0 || max_work_bytes > PROMOTION_COPY_TREE_MAX_WORK_BYTES {
        return Err("promotion tree copy maxWorkBytes exceeds its native budget".to_string());
    }
    let durability = parse_copy_durability(req, CopyDurability::Strict)?;
    let mut budget = PromotionCopyBudget {
        bytes: 0,
        entries: 0,
        work_bytes: 0,
        max_bytes,
        max_entries: PROMOTION_COPY_TREE_MAX_ENTRIES,
        max_work_bytes,
    };
    promotion_copy_tree_contents(&source_root, &destination_root, &mut budget, "", durability)?;
    if durability == CopyDurability::Strict {
        source_root
            .sync_all()
            .map_err(|error| format!("sync promotion tree source failed: {error}"))?;
        destination_root
            .sync_all()
            .map_err(|error| format!("sync promotion tree destination failed: {error}"))?;
    }
    promotion_test_pause(req, "promotion-copy-tree-final-observe")?;
    Ok(json!({
        "result": {
            "bytes": budget.bytes,
            "entries": budget.entries,
            "workBytes": budget.work_bytes,
        }
    }))
}

fn parse_copy_durability(req: &Value, default: CopyDurability) -> Result<CopyDurability, String> {
    match req.get("durability") {
        None | Some(Value::Null) => Ok(default),
        Some(Value::String(s)) if s == "strict" => Ok(CopyDurability::Strict),
        Some(Value::String(s)) if s == "ephemeral" => Ok(CopyDurability::Ephemeral),
        Some(_) => Err("invalid copy durability".to_string()),
    }
}

#[cfg(target_os = "macos")]
fn try_clonefileat(
    src_parent_fd: std::os::fd::RawFd,
    src_name: &std::ffi::CStr,
    dst_parent_fd: std::os::fd::RawFd,
    dst_name: &std::ffi::CStr,
) -> Result<(), std::io::Error> {
    unsafe extern "C" {
        fn clonefileat(
            src_dirfd: libc::c_int,
            src: *const libc::c_char,
            dst_dirfd: libc::c_int,
            dst: *const libc::c_char,
            flags: libc::c_uint,
        ) -> libc::c_int;
    }
    const CLONE_NOFOLLOW: libc::c_uint = 0x0001;
    let rc = unsafe {
        clonefileat(
            src_parent_fd,
            src_name.as_ptr(),
            dst_parent_fd,
            dst_name.as_ptr(),
            CLONE_NOFOLLOW,
        )
    };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(target_os = "macos")]
fn clonefile_fallback_eligible(error: &std::io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(libc::EXDEV) | Some(libc::ENOTSUP) | Some(libc::EOPNOTSUPP) | Some(libc::ENOSYS)
    )
}

/// Clone (APFS `clonefileat` when supported) or copy a descriptor-bound directory
/// into a missing leaf below `destinationRoot`.  The destination leaf must not
/// already exist (`EEXIST` fails closed).
pub(crate) fn op_promotion_bound_clone_tree(req: &Value) -> Result<Value, String> {
    let (source_root, _source_root_identity, _source_capability) = open_promotion_bound_root(
        req,
        "sourceRoot",
        "sourceRootIdentity",
        "sourceRootCapability",
    )?;
    let source_components = promotion_components_for(req, "sourceComponents")?;
    let source_parent = open_promotion_parent(&source_root, &source_components, "clone source")?;
    let (destination_root, _destination_root_identity, _destination_capability) =
        open_promotion_bound_root(
            req,
            "destinationRoot",
            "destinationRootIdentity",
            "destinationRootCapability",
        )?;
    let destination_components = promotion_components_for(req, "destinationComponents")?;
    let destination_parent = open_promotion_parent(
        &destination_root,
        &destination_components,
        "clone destination",
    )?;
    let max_bytes = req
        .get("maxBytes")
        .and_then(Value::as_u64)
        .unwrap_or(PROMOTION_COPY_TREE_MAX_BYTES);
    if max_bytes == 0 || max_bytes > PROMOTION_COPY_TREE_MAX_BYTES {
        return Err("promotion tree clone maxBytes exceeds its native budget".to_string());
    }
    let max_work_bytes = req
        .get("maxWorkBytes")
        .and_then(Value::as_u64)
        .unwrap_or(PROMOTION_COPY_TREE_MAX_WORK_BYTES);
    if max_work_bytes == 0 || max_work_bytes > PROMOTION_COPY_TREE_MAX_WORK_BYTES {
        return Err("promotion tree clone maxWorkBytes exceeds its native budget".to_string());
    }
    let durability = parse_copy_durability(req, CopyDurability::Ephemeral)?;
    let allow_fallback_copy = req
        .get("allowFallbackCopy")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let force_fallback = req
        .get("forceFallback")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || req
            .get("testHook")
            .and_then(|hook| hook.get("stage"))
            .and_then(Value::as_str)
            == Some("promotion-clone-tree-force-fallback");

    let (_, source_name) = source_components
        .last()
        .expect("non-empty source components");
    let (_, destination_name) = destination_components
        .last()
        .expect("non-empty destination components");

    let source_stat = stat_at(source_parent.as_raw_fd(), source_name)
        .map_err(|error| format!("stat promotion clone source failed: {error}"))?;
    if !source_stat.is_dir() || source_stat.is_symlink() {
        return Err("promotion clone source is not a regular directory".to_string());
    }
    match stat_at(destination_parent.as_raw_fd(), destination_name) {
        Ok(_) => return Err("promotion clone destination already exists".to_string()),
        Err(error) if missing_path(&error) => {}
        Err(error) => return Err(format!("stat promotion clone destination failed: {error}")),
    }

    let destination_root_path = s(req, "destinationRoot")?;
    let destination_full_path =
        promotion_path_with_components(&destination_root_path, &destination_components);

    #[cfg(target_os = "macos")]
    if !force_fallback {
        match try_clonefileat(
            source_parent.as_raw_fd(),
            source_name,
            destination_parent.as_raw_fd(),
            destination_name,
        ) {
            Ok(()) => {
                let dest_dir = open_at(
                    destination_parent.as_raw_fd(),
                    destination_name,
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
                .map_err(|error| format!("open cloned promotion directory failed: {error}"))?;
                let dest_stat = stat_file(&dest_dir)
                    .map_err(|error| format!("fstat cloned promotion directory failed: {error}"))?;
                let dest_path_stat = stat_at(destination_parent.as_raw_fd(), destination_name)
                    .map_err(|error| format!("stat cloned promotion directory failed: {error}"))?;
                if !dest_stat.is_dir()
                    || dest_stat.is_symlink()
                    || dest_stat != dest_path_stat
                {
                    return Err("cloned promotion directory identity mismatch".to_string());
                }
                let identity = PromotionIdentity {
                    dev: dest_stat.dev,
                    ino: dest_stat.ino,
                };
                let capability =
                    issue_promotion_root_capability(&destination_full_path, identity)?;
                return Ok(json!({
                    "result": {
                        "mode": "clonefile",
                        "identity": {
                            "dev": identity.dev.to_string(),
                            "ino": identity.ino.to_string(),
                        },
                        "capability": capability,
                        "bytes": 0,
                        "entries": 0,
                        "workBytes": 0,
                    }
                }));
            }
            Err(error) if !clonefile_fallback_eligible(&error) => {
                return Err(format!("clonefileat failed: {error}"));
            }
            Err(_) => {}
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = force_fallback;

    if !allow_fallback_copy {
        return Err("clonefile unsupported and fallback disabled".to_string());
    }

    let source_dir = open_at(
        source_parent.as_raw_fd(),
        source_name,
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
    )
    .map_err(|error| format!("open clone source directory failed: {error}"))?;
    let opened_source = stat_file(&source_dir)
        .map_err(|error| format!("fstat clone source directory failed: {error}"))?;
    if opened_source != source_stat || !opened_source.is_dir() || opened_source.is_symlink() {
        return Err("promotion clone source directory changed while opening".to_string());
    }
    promotion_mkdir_at(
        destination_parent.as_raw_fd(),
        destination_name,
        (source_stat.mode & 0o777) as libc::mode_t,
    )
    .map_err(|error| format!("create clone destination directory failed: {error}"))?;
    let dest_dir = open_at(
        destination_parent.as_raw_fd(),
        destination_name,
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
    )
    .map_err(|error| format!("open clone destination directory failed: {error}"))?;
    let dest_stat = stat_file(&dest_dir)
        .map_err(|error| format!("fstat clone destination directory failed: {error}"))?;
    let dest_path_stat = stat_at(destination_parent.as_raw_fd(), destination_name)
        .map_err(|error| format!("stat clone destination directory failed: {error}"))?;
    if !dest_stat.is_dir() || dest_stat != dest_path_stat {
        return Err("clone destination directory changed while opening".to_string());
    }
    let mut budget = PromotionCopyBudget {
        bytes: 0,
        entries: 0,
        work_bytes: 0,
        max_bytes,
        max_entries: PROMOTION_COPY_TREE_MAX_ENTRIES,
        max_work_bytes,
    };
    promotion_copy_tree_contents(&source_dir, &dest_dir, &mut budget, "", durability)?;
    if durability == CopyDurability::Strict {
        dest_dir
            .sync_all()
            .map_err(|error| format!("sync clone destination failed: {error}"))?;
    }
    let identity = PromotionIdentity {
        dev: dest_stat.dev,
        ino: dest_stat.ino,
    };
    let capability = issue_promotion_root_capability(&destination_full_path, identity)?;
    Ok(json!({
        "result": {
            "mode": "copy",
            "identity": {
                "dev": identity.dev.to_string(),
                "ino": identity.ino.to_string(),
            },
            "capability": capability,
            "bytes": budget.bytes,
            "entries": budget.entries,
            "workBytes": budget.work_bytes,
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::promote_fs::{PromotionIdentity, issue_promotion_root_capability};
    use crate::test_fixture::TestTempDir;
    use serde_json::{Value, json};
    use std::fs;
    use std::os::unix::fs::{MetadataExt, symlink};
    use std::path::Path;

    fn bound_root_params(dir: &Path) -> (String, Value, String) {
        let meta = fs::metadata(dir).expect("stat bound root");
        let path_str = dir.to_string_lossy().into_owned();
        let identity = PromotionIdentity {
            dev: meta.dev(),
            ino: meta.ino(),
        };
        let cap = issue_promotion_root_capability(&path_str, identity).expect("issue cap");
        (
            path_str,
            json!({ "dev": identity.dev.to_string(), "ino": identity.ino.to_string() }),
            cap,
        )
    }

    #[test]
    fn bound_clone_tree_clones_with_cow_isolation_and_handles_fallback_and_errors() {
        let fixture = TestTempDir::new("bound-clone-tree");
        let src_parent = fixture.join("src");
        let dst_parent = fixture.join("dst");
        fs::create_dir_all(src_parent.join("node_modules/pkg")).expect("create source tree");
        fs::create_dir_all(&dst_parent).expect("create dst parent");
        fs::write(src_parent.join("node_modules/pkg/index.js"), b"v1").expect("write source file");
        symlink(
            src_parent.join("node_modules"),
            src_parent.join("sym_nm"),
        )
        .expect("create source symlink");

        let (src_root, src_id, src_cap) = bound_root_params(&src_parent);
        let (dst_root, dst_id, dst_cap) = bound_root_params(&dst_parent);

        let cloned = op_promotion_bound_clone_tree(&json!({
            "sourceRoot": src_root,
            "sourceRootIdentity": src_id,
            "sourceRootCapability": src_cap,
            "sourceComponents": ["node_modules"],
            "destinationRoot": dst_root,
            "destinationRootIdentity": dst_id,
            "destinationRootCapability": dst_cap,
            "destinationComponents": ["node_modules"],
        }))
        .expect("clone tree succeeds");
        #[cfg(target_os = "macos")]
        assert_eq!(cloned["result"]["mode"], json!("clonefile"));
        assert!(cloned["result"]["identity"]["dev"].is_string());
        assert!(cloned["result"]["identity"]["ino"].is_string());
        assert!(!cloned["result"]["capability"].as_str().unwrap_or("").is_empty());

        let dst_file = dst_parent.join("node_modules/pkg/index.js");
        assert_eq!(fs::read(&dst_file).expect("read cloned file"), b"v1");
        fs::write(&dst_file, b"v2-mutated").expect("mutate cloned file");
        assert_eq!(
            fs::read(src_parent.join("node_modules/pkg/index.js")).expect("read source file"),
            b"v1",
            "mutating clone must leave source untouched"
        );

        let exists_err = op_promotion_bound_clone_tree(&json!({
            "sourceRoot": src_root,
            "sourceRootIdentity": src_id,
            "sourceRootCapability": src_cap,
            "sourceComponents": ["node_modules"],
            "destinationRoot": dst_root,
            "destinationRootIdentity": dst_id,
            "destinationRootCapability": dst_cap,
            "destinationComponents": ["node_modules"],
        }))
        .expect_err("cloning into existing destination must fail closed");
        assert!(!exists_err.is_empty());

        let symlink_err = op_promotion_bound_clone_tree(&json!({
            "sourceRoot": src_root,
            "sourceRootIdentity": src_id,
            "sourceRootCapability": src_cap,
            "sourceComponents": ["sym_nm"],
            "destinationRoot": dst_root,
            "destinationRootIdentity": dst_id,
            "destinationRootCapability": dst_cap,
            "destinationComponents": ["sym_dst"],
        }))
        .expect_err("symlink source must fail closed");
        assert!(!symlink_err.is_empty());

        let fallback = op_promotion_bound_clone_tree(&json!({
            "sourceRoot": src_root,
            "sourceRootIdentity": src_id,
            "sourceRootCapability": src_cap,
            "sourceComponents": ["node_modules"],
            "destinationRoot": dst_root,
            "destinationRootIdentity": dst_id,
            "destinationRootCapability": dst_cap,
            "destinationComponents": ["fallback_nm"],
            "forceFallback": true,
            "durability": "ephemeral",
        }))
        .expect("forced fallback copy succeeds");
        assert_eq!(fallback["result"]["mode"], json!("copy"));
        assert!(fallback["result"]["identity"]["dev"].is_string());
        assert!(fallback["result"]["identity"]["ino"].is_string());
        assert!(!fallback["result"]["capability"].as_str().unwrap_or("").is_empty());
        assert_eq!(
            fs::read(dst_parent.join("fallback_nm/pkg/index.js")).expect("read fallback file"),
            b"v1"
        );

        let disallowed_err = op_promotion_bound_clone_tree(&json!({
            "sourceRoot": src_root,
            "sourceRootIdentity": src_id,
            "sourceRootCapability": src_cap,
            "sourceComponents": ["node_modules"],
            "destinationRoot": dst_root,
            "destinationRootIdentity": dst_id,
            "destinationRootCapability": dst_cap,
            "destinationComponents": ["disallowed_nm"],
            "forceFallback": true,
            "allowFallbackCopy": false,
        }))
        .expect_err("disallowed fallback copy must fail closed");
        assert!(!disallowed_err.is_empty());
    }
}
