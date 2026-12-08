//! Read-only repository inspection ops: head, topology, status, diff,
//! tree and file reads, and the ignore list.
use std::fs;
use std::path::PathBuf;

use base64::Engine as _;
use git2::{ErrorCode, ObjectFormat, Oid, Repository, RepositoryOpenFlags, StatusOptions};
use serde_json::{Value, json};

use crate::util::{
    has_git_segment, is_safe_relative, missing_path, normalize_system_alias_path, open_repo,
    require_utf8_git_path, require_utf8_path_bytes, require_utf8_rel_path, s,
};
use crate::{
    GitTreeBudget, PROMOTION_DIRECTORY_MAX_DEPTH, PROMOTION_PATH_MAX_BYTES, READ_BLOB_MAX_BYTES,
    TreeLookupKind, git_blob_bytes_bounded, git_blob_size_bounded, git_tree_entry_path,
    git_tree_object_bounded, tree_lookup,
};

pub(crate) fn op_git_head(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let repo = open_repo(&root)?;
    // Distinguish an unborn branch from a broken repository: the caller
    // treats null as "no commits yet", but must see every real failure.
    let head = match repo.head() {
        Ok(head) => head.target().map(|oid| oid.to_string()),
        Err(err) if err.code() == ErrorCode::UnbornBranch => None,
        Err(err) => return Err(format!("git head failed: {err}")),
    };
    Ok(json!({ "head": head }))
}

pub(crate) fn op_git_branch(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let root = normalize_system_alias_path(&root, "repository root")
        .map_err(|err| format!("the Git repository could not be opened: {err}"))?;
    let repo = match Repository::open_ext(&root, RepositoryOpenFlags::empty(), None::<&str>) {
        Ok(repo) => repo,
        Err(err) if err.code() == ErrorCode::NotFound && !git_marker_present(&root)? => {
            return Ok(json!({ "branch": Value::Null }));
        }
        Err(err) => return Err(format!("the Git repository could not be opened: {err}")),
    };
    let branch = match repo.head() {
        Ok(head) => {
            if head.is_branch() {
                head.shorthand()
                    .ok()
                    .map(str::to_string)
                    .or_else(|| {
                        head.name()
                            .ok()
                            .map(|n| n.strip_prefix("refs/heads/").unwrap_or(n).to_string())
                    })
            } else {
                head.target()
                    .map(|oid| oid.to_string().chars().take(7).collect::<String>())
            }
        }
        Err(err) if err.code() == ErrorCode::UnbornBranch => {
            let head_ref = repo
                .find_reference("HEAD")
                .map_err(|err| format!("git branch failed: {err}"))?;
            head_ref
                .symbolic_target()
                .ok()
                .flatten()
                .map(|target| target.strip_prefix("refs/heads/").unwrap_or(target).to_string())
        }
        Err(err) => return Err(format!("git branch failed: {err}")),
    };
    Ok(json!({ "branch": branch }))
}

pub(crate) fn op_git_top_level(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    // Not-a-repo stays a null root so callers can distinguish absence from
    // a repository that exists but cannot be opened. Every other open
    // failure is an error; collapsing those to null forged "not a repo".
    let root = normalize_system_alias_path(&root, "repository root")
        .map_err(|err| format!("the Git repository could not be opened: {err}"))?;
    let repo = match Repository::open_ext(&root, RepositoryOpenFlags::empty(), None::<&str>) {
        Ok(repo) => repo,
        Err(err) if err.code() == ErrorCode::NotFound && !git_marker_present(&root)? => {
            return Ok(json!({ "root": null }));
        }
        Err(err) => return Err(format!("the Git repository could not be opened: {err}")),
    };
    let top = match repo.workdir() {
        Some(workdir) => Some(canonical_git_workdir(workdir)?),
        None if repo.is_bare() => None,
        None => {
            return Err("the Git repository has no workdir".to_string());
        }
    };
    Ok(json!({ "root": top }))
}

fn canonical_git_workdir(workdir: &std::path::Path) -> Result<String, String> {
    let canonical = fs::canonicalize(workdir)
        .map_err(|e| format!("the Git workdir could not be canonicalized: {e}"))?;
    canonical
        .to_str()
        .map(str::to_string)
        .ok_or_else(|| "the Git workdir is not valid UTF-8".to_string())
}

fn git_marker_present(root: &std::path::Path) -> Result<bool, String> {
    if git_marker_stat(&root.join(".git"), "Git marker")?.is_some() {
        return Ok(true);
    }
    Ok(git_marker_stat(&root.join("HEAD"), "HEAD")?.is_some()
        && git_marker_stat(&root.join("objects"), "Git objects")?.is_some())
}

fn git_marker_stat(path: &std::path::Path, what: &str) -> Result<Option<()>, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(Some(())),
        Err(error) if missing_path(&error) => Ok(None),
        Err(error) => Err(format!("inspect {what} failed: {error}")),
    }
}

pub(crate) fn op_git_common_dir(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let repo = open_repo(&root)?;
    Ok(json!({ "gitDir": repo.commondir().to_string_lossy().into_owned() }))
}

pub(crate) fn op_git_object_format(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let repo = open_repo(&root)?;
    let format = match repo.object_format() {
        ObjectFormat::Sha1 => "sha1",
        ObjectFormat::Sha256 => "sha256",
    };
    Ok(json!({ "format": format }))
}

/// The configured remotes of a repository, origin first.
pub(crate) fn op_git_remotes(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let root = normalize_system_alias_path(&root, "repository root")
        .map_err(|err| format!("the Git repository could not be opened: {err}"))?;
    let repo = match Repository::open_ext(&root, RepositoryOpenFlags::empty(), None::<&str>) {
        Ok(repo) => repo,
        Err(err) if err.code() == ErrorCode::NotFound && !git_marker_present(&root)? => {
            return Ok(json!({ "remotes": [] }));
        }
        Err(err) => return Err(format!("the Git repository could not be opened: {err}")),
    };
    let names = repo.remotes().map_err(|e| format!("git remotes failed: {e}"))?;
    let mut remotes: Vec<(String, String)> = Vec::new();
    for name in names.iter().filter_map(|name| name.ok().flatten()) {
        let Ok(remote) = repo.find_remote(name) else {
            continue;
        };
        let Some(url) = remote.url().ok().map(str::trim).filter(|url| !url.is_empty()) else {
            continue;
        };
        remotes.push((name.to_string(), url.to_string()));
    }
    remotes.sort_by(|a, b| (a.0 != "origin", &a.0).cmp(&(b.0 != "origin", &b.0)));
    let remotes: Vec<Value> = remotes
        .into_iter()
        .map(|(name, url)| json!({ "name": name, "url": url }))
        .collect();
    Ok(json!({ "remotes": remotes }))
}

pub(crate) fn op_ls_tracked(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let repo = open_repo(&root)?;
    let index = repo.index().map_err(|e| e.to_string())?;
    let mut paths: Vec<String> = Vec::new();
    for entry in index.iter() {
        paths.push(require_utf8_path_bytes(entry.path.clone(), "tracked")?);
    }
    Ok(json!({ "paths": paths }))
}

// ------------------------------------------------- candidate repo queries --

/// The working-directory status of a candidate repo: staged, unstaged,
/// and untracked changes as porcelain would report them.
pub(crate) fn op_repo_status(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let repo = open_repo(&root)?;
    let statuses = repo.statuses(None).map_err(|e| e.to_string())?;
    let mut changes: Vec<Value> = Vec::new();
    for status in statuses.iter() {
        let path = require_utf8_git_path(status.path(), "status")?;
        let flags = status.status();
        let kind = if flags.is_wt_deleted() || flags.is_index_deleted() {
            "deleted"
        } else if flags.is_wt_new() || flags.is_index_new() {
            "created"
        } else {
            "modified"
        };
        changes.push(json!({ "relPath": path, "status": kind }));
    }
    changes.sort_by(|x, y| {
        x.get("relPath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .cmp(y.get("relPath").and_then(Value::as_str).unwrap_or(""))
    });
    Ok(json!({ "changes": changes }))
}

/// The committed changes between two commits of a candidate repo.
pub(crate) fn op_repo_diff(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let repo = open_repo(&root)?;
    let from = repo
        .revparse_single(&s(req, "from")?)
        .map_err(|e| e.to_string())?;
    let to = repo
        .revparse_single(&s(req, "to")?)
        .map_err(|e| e.to_string())?;
    let from_tree = from.peel_to_tree().map_err(|e| e.to_string())?;
    let to_tree = to.peel_to_tree().map_err(|e| e.to_string())?;
    let diff = repo
        .diff_tree_to_tree(Some(&from_tree), Some(&to_tree), None)
        .map_err(|e| e.to_string())?;
    let mut changes: Vec<Value> = Vec::new();
    for delta in diff.deltas() {
        use git2::Delta;
        match delta.status() {
            Delta::Added => {
                let rel_path = require_utf8_rel_path(delta.new_file().path(), "diff")?;
                changes.push(json!({ "relPath": rel_path, "status": "created" }));
            }
            Delta::Deleted => {
                let rel_path = require_utf8_rel_path(delta.old_file().path(), "diff")?;
                changes.push(json!({ "relPath": rel_path, "status": "deleted" }));
            }
            Delta::Modified | Delta::Typechange | Delta::Conflicted => {
                let rel_path = require_utf8_rel_path(delta.new_file().path(), "diff")?;
                changes.push(json!({ "relPath": rel_path, "status": "modified" }));
            }
            Delta::Renamed => {
                let old_path = require_utf8_rel_path(delta.old_file().path(), "diff")?;
                let new_path = require_utf8_rel_path(delta.new_file().path(), "diff")?;
                changes.push(json!({ "relPath": old_path, "status": "deleted" }));
                changes.push(json!({ "relPath": new_path, "status": "created" }));
            }
            Delta::Copied => {
                let rel_path = require_utf8_rel_path(delta.new_file().path(), "diff")?;
                changes.push(json!({ "relPath": rel_path, "status": "created" }));
            }
            Delta::Unmodified | Delta::Unreadable | Delta::Untracked | Delta::Ignored => {}
        }
    }
    changes.sort_by(|x, y| {
        x.get("relPath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .cmp(y.get("relPath").and_then(Value::as_str).unwrap_or(""))
    });
    Ok(json!({ "changes": changes }))
}

/// Recent commit subjects from HEAD, newest first and bounded by `limit`.
pub(crate) fn op_repo_log(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let repo = open_repo(&root)?;
    let limit = req
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(5)
        .clamp(1, 20) as usize;
    match repo.head() {
        Ok(_) => {}
        Err(err) if matches!(err.code(), ErrorCode::UnbornBranch | ErrorCode::NotFound) => {
            return Ok(json!({ "subjects": [] }));
        }
        Err(err) => return Err(format!("repo-log head failed: {err}")),
    }
    let mut walk = repo
        .revwalk()
        .map_err(|e| format!("repo-log revwalk failed: {e}"))?;
    walk.set_sorting(git2::Sort::TIME).map_err(|e| e.to_string())?;
    walk.push_head().map_err(|e| e.to_string())?;
    let mut subjects: Vec<String> = Vec::new();
    for oid in walk {
        if subjects.len() >= limit {
            break;
        }
        let oid = oid.map_err(|e| format!("repo-log walk failed: {e}"))?;
        let commit = repo
            .find_commit(oid)
            .map_err(|e| format!("repo-log commit failed: {e}"))?;
        if let Ok(Some(summary)) = commit.summary() {
            let summary = summary.trim();
            if !summary.is_empty() {
                subjects.push(summary.to_string());
            }
        }
    }
    Ok(json!({ "subjects": subjects }))
}

/// The recursive tree of a candidate commit with blob sizes.
pub(crate) fn op_repo_tree(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let repo = open_repo(&root)?;
    let commit = repo
        .revparse_single(&s(req, "commit")?)
        .map_err(|e| e.to_string())?;
    let tree = commit.peel_to_tree().map_err(|e| e.to_string())?;
    let mut entries: Vec<Value> = Vec::new();
    collect_repo_tree(&repo, &tree, "", &mut entries)?;
    Ok(json!({ "entries": entries }))
}

fn collect_repo_tree(
    repo: &Repository,
    tree: &git2::Tree,
    prefix: &str,
    out: &mut Vec<Value>,
) -> Result<(), String> {
    // Iterative walk: a deep tree must not overflow the stack.
    let mut stack: Vec<(Oid, String)> = vec![(tree.id(), prefix.to_string())];
    let mut budget = GitTreeBudget::new();
    while let Some((current_oid, current_prefix)) = stack.pop() {
        let depth = current_prefix
            .split('/')
            .filter(|part| !part.is_empty())
            .count();
        if depth > PROMOTION_DIRECTORY_MAX_DEPTH {
            return Err("Git repository tree exceeds its depth bound".to_string());
        }
        let current = git_tree_object_bounded(repo, current_oid, &mut budget)?;
        for entry in current.iter() {
            budget.charge_entry()?;
            let name = entry.name().map_err(|e| e.to_string())?;
            let kind = entry
                .kind()
                .ok_or("Git repository tree entry has no object type")?;
            if kind == git2::ObjectType::Tree && depth >= PROMOTION_DIRECTORY_MAX_DEPTH {
                return Err("Git repository tree exceeds its depth bound".to_string());
            }
            let path = git_tree_entry_path(&current_prefix, name)?;
            budget.charge_work(
                u64::try_from(path.len() + name.len())
                    .map_err(|_| "Git repository tree work accounting overflow")?,
            )?;
            match kind {
                git2::ObjectType::Tree => {
                    if entry.filemode() as u32 != 0o040000 {
                        return Err(format!(
                            "Git repository tree entry {path} has an invalid mode"
                        ));
                    }
                    stack.push((entry.id(), path));
                }
                git2::ObjectType::Blob => {
                    let mode = entry.filemode() as u32;
                    let max_blob = match mode {
                        0o100644 | 0o100755 => READ_BLOB_MAX_BYTES,
                        0o120000 => PROMOTION_PATH_MAX_BYTES as u64,
                        _ => {
                            return Err(format!(
                                "Git repository tree entry {path} has an unsupported mode"
                            ));
                        }
                    };
                    let size = git_blob_size_bounded(
                        repo,
                        entry.id(),
                        max_blob,
                        &format!("Git repository blob {path}"),
                    )?;
                    budget.charge_bytes(size)?;
                    out.push(json!({ "path": path, "mode": format!("{:o}", entry.filemode()), "size": size }));
                }
                _ => {
                    return Err(format!(
                        "Git repository tree entry {path} has an unsupported object type"
                    ));
                }
            }
        }
    }
    Ok(())
}

/// One file of a candidate commit, or null when absent.
pub(crate) fn op_repo_file(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let repo = open_repo(&root)?;
    let commit = repo
        .revparse_single(&s(req, "commit")?)
        .map_err(|e| e.to_string())?;
    let tree = commit.peel_to_tree().map_err(|e| e.to_string())?;
    let rel = s(req, "path")?;
    let content = match tree_lookup(&repo, tree.id(), &rel, TreeLookupKind::Blob)? {
        Some((_, oid)) => {
            let bytes =
                git_blob_bytes_bounded(&repo, oid, READ_BLOB_MAX_BYTES, &format!("blob {rel}"))?;
            Some(base64::engine::general_purpose::STANDARD.encode(bytes))
        }
        None => None,
    };
    Ok(json!({ "content": content }))
}

/// The ignored untracked files of a candidate repo.
pub(crate) fn op_ls_ignored(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let repo = open_repo(&root)?;
    let statuses = repo
        .statuses(Some(
            &mut StatusOptions::new()
                .include_untracked(true)
                .include_ignored(true),
        ))
        .map_err(|e| e.to_string())?;
    let mut paths: Vec<String> = Vec::new();
    for status in statuses.iter() {
        if !status.status().is_ignored() {
            continue;
        }
        paths.push(require_utf8_git_path(status.path(), "ignored")?);
    }
    paths.sort();
    Ok(json!({ "paths": paths }))
}

pub(crate) fn op_git_check_ignored(req: &Value) -> Result<Value, String> {
    let root = PathBuf::from(s(req, "root")?);
    let raw_paths = req
        .get("paths")
        .and_then(Value::as_array)
        .ok_or("missing paths array")?;
    if raw_paths.len() > crate::PROMOTION_COMPONENT_ARRAY_MAX_ENTRIES {
        return Err("git-check-ignored paths exceed the bound".to_string());
    }
    let mut candidates = Vec::with_capacity(raw_paths.len());
    for entry in raw_paths {
        let rel = entry.as_str().ok_or("git-check-ignored path must be a string")?;
        if !is_safe_relative(rel) || has_git_segment(rel) || rel.len() > PROMOTION_PATH_MAX_BYTES {
            return Err(format!("unsafe git-check-ignored path: {rel}"));
        }
        candidates.push(rel.to_string());
    }
    let repo = open_repo(&root)?;
    let mut ignored = Vec::new();
    for rel in candidates {
        if repo
            .is_path_ignored(std::path::Path::new(&rel))
            .map_err(|e| e.to_string())?
        {
            ignored.push(rel);
        }
    }
    Ok(json!({ "ignored": ignored }))
}

#[cfg(test)]
mod tests {
    use super::{canonical_git_workdir, git_marker_present};
    use crate::test_fixture::TestTempDir;
    use git2::Repository;
    use serde_json::json;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};

    #[test]
    fn canonical_git_workdir_fails_when_path_is_missing() {
        let err = canonical_git_workdir(Path::new("/termina-missing-workdir-does-not-exist"))
            .expect_err("missing workdir must not be forged as a root");
        assert!(
            err.contains("the Git workdir could not be canonicalized"),
            "expected canonicalize error, got {err}"
        );
    }

    struct ModeRestore {
        path: PathBuf,
        permissions: fs::Permissions,
    }

    impl Drop for ModeRestore {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, self.permissions.clone());
        }
    }

    #[test]
    fn git_marker_inspect_failure_is_an_error() {
        let fixture = TestTempDir::new("git-marker");
        let path = fixture.path().to_path_buf();
        fs::create_dir_all(path.join("source")).expect("create source");
        fs::write(path.join("source").join(".git"), "gitdir: missing\n").expect("write gitfile");
        let permissions = fs::metadata(&path).expect("stat parent").permissions();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).expect("chmod parent");
        let restore = ModeRestore {
            path: path.clone(),
            permissions,
        };
        let err = git_marker_present(&path.join("source"))
            .expect_err("unreadable Git marker must fail closed");
        drop(restore);
        assert!(
            err.contains("inspect Git marker failed"),
            "expected inspect error, got {err}"
        );
    }

    #[test]
    fn git_check_ignored_returns_only_ignored_paths_and_rejects_unsafe_paths() {
        let fixture = TestTempDir::new("git-check-ignored");
        let root = fixture.path();
        Repository::init(root).expect("init repo");
        fs::write(root.join(".gitignore"), "target/\n**/node_modules/\n").expect("write gitignore");
        fs::create_dir_all(root.join("target")).expect("create target");
        fs::create_dir_all(root.join("packages/app/node_modules")).expect("create nested node_modules");
        fs::create_dir_all(root.join("src")).expect("create src");
        fs::write(root.join("src/main.rs"), "fn main() {}\n").expect("write main");

        let response = super::op_git_check_ignored(&json!({
            "root": root,
            "paths": ["target", "packages/app/node_modules", "src/main.rs", "absent"]
        }))
        .expect("git-check-ignored succeeds");
        assert_eq!(
            response["ignored"],
            json!(["target", "packages/app/node_modules"])
        );

        let traversal = super::op_git_check_ignored(&json!({
            "root": root,
            "paths": ["../escape"]
        }))
        .expect_err("path traversal must fail");
        assert!(traversal.contains("unsafe"), "unexpected error: {traversal}");

        let git_path = super::op_git_check_ignored(&json!({
            "root": root,
            "paths": [".git/config"]
        }))
        .expect_err(".git path must fail");
        assert!(git_path.contains("unsafe"), "unexpected error: {git_path}");
    }

    #[test]
    fn repo_log_reads_recent_subjects_and_handles_unborn_repo() {
        let fixture = TestTempDir::new("repo-log");
        let root = fixture.path();
        let repo = Repository::init(root).expect("init repo");

        let unborn = super::op_repo_log(&json!({ "root": root })).expect("unborn repo log");
        assert_eq!(unborn["subjects"], json!([]));

        let tree_id = repo
            .treebuilder(None)
            .expect("treebuilder")
            .write()
            .expect("empty tree");
        let tree = repo.find_tree(tree_id).expect("find tree");
        let mut parent: Option<git2::Commit> = None;
        for (i, subject) in ["first commit", "second commit", "third commit"].iter().enumerate() {
            let sig = git2::Signature::new(
                "termina",
                "dev@termina.local",
                &git2::Time::new(1_000 + i as i64, 0),
            )
            .expect("signature");
            let parents: Vec<&git2::Commit> = parent.iter().collect();
            let oid = repo
                .commit(Some("HEAD"), &sig, &sig, subject, &tree, &parents)
                .expect("commit");
            parent = Some(repo.find_commit(oid).expect("find commit"));
        }

        let bounded = super::op_repo_log(&json!({ "root": root, "limit": 2 })).expect("bounded log");
        assert_eq!(bounded["subjects"], json!(["third commit", "second commit"]));
        let all = super::op_repo_log(&json!({ "root": root })).expect("default log");
        assert_eq!(
            all["subjects"],
            json!(["third commit", "second commit", "first commit"])
        );
    }

    #[test]
    fn git_remotes_non_repo_is_empty() {
        let fixture = TestTempDir::new("git-remotes-non-repo");
        let response = super::op_git_remotes(&json!({ "root": fixture.path() }))
            .expect("non-repo remotes");
        assert_eq!(response["remotes"], json!([]));
    }

    #[test]
    fn git_remotes_without_remotes_is_empty() {
        let fixture = TestTempDir::new("git-remotes-empty");
        let root = fixture.path();
        Repository::init(root).expect("init repo");
        let response = super::op_git_remotes(&json!({ "root": root })).expect("repo remotes");
        assert_eq!(response["remotes"], json!([]));
    }

    #[test]
    fn git_remotes_lists_origin_first_then_alphabetical() {
        let fixture = TestTempDir::new("git-remotes-order");
        let root = fixture.path();
        let repo = Repository::init(root).expect("init repo");
        repo.remote("upstream", "https://github.com/org/upstream.git")
            .expect("upstream remote");
        repo.remote("origin", "git@github.com:org/repo.git")
            .expect("origin remote");
        let response = super::op_git_remotes(&json!({ "root": root })).expect("remotes");
        assert_eq!(
            response["remotes"],
            json!([
                { "name": "origin", "url": "git@github.com:org/repo.git" },
                { "name": "upstream", "url": "https://github.com/org/upstream.git" },
            ])
        );
    }

    #[test]
    fn git_branch_reports_branch_unborn_detached_and_non_repo() {
        let non_repo = TestTempDir::new("git-branch-non-repo");
        let missing = super::op_git_branch(&json!({ "root": non_repo.path() }))
            .expect("non-repo returns null");
        assert_eq!(missing["branch"], serde_json::Value::Null);

        let fixture = TestTempDir::new("git-branch-repo");
        let root = fixture.path();
        let repo = Repository::init(root).expect("init repo");
        let unborn = super::op_git_branch(&json!({ "root": root })).expect("unborn repo");
        let unborn_name = unborn["branch"].as_str().expect("unborn branch name");
        assert!(!unborn_name.is_empty());

        fs::write(root.join("README.md"), "hi\n").expect("write file");
        let mut index = repo.index().expect("index");
        index
            .add_path(Path::new("README.md"))
            .expect("add readme");
        let tree_id = index.write_tree().expect("write tree");
        let tree = repo.find_tree(tree_id).expect("find tree");
        let sig = git2::Signature::now("Termina", "dev@termina.local").expect("sig");
        let oid = repo
            .commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
            .expect("commit");
        let commit = repo.find_commit(oid).expect("find commit");
        repo.branch("feat/mineral-ui", &commit, true)
            .expect("create branch");
        repo.set_head("refs/heads/feat/mineral-ui")
            .expect("switch head");
        let switched = super::op_git_branch(&json!({ "root": root })).expect("switched branch");
        assert_eq!(switched["branch"], json!("feat/mineral-ui"));

        repo.set_head_detached(oid).expect("detach head");
        let detached = super::op_git_branch(&json!({ "root": root })).expect("detached head");
        let expected_prefix: String = oid.to_string().chars().take(7).collect();
        assert_eq!(detached["branch"], json!(expected_prefix));
    }
}
