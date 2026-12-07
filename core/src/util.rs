//! Shared plumbing: JSON request accessors, time, object-format helpers,
//! path-safety checks, and descriptor-relative file operations.
use std::ffi::{CStr, CString};
use std::fs;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use git2::{ObjectFormat, Oid, Repository, RepositoryOpenFlags};
use serde_json::Value;
use sha1::Sha1;
use sha2::{Digest, Sha256};

use crate::PROMOTION_PATH_MAX_BYTES;
use crate::store::FileIdentity;

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn s(v: &Value, key: &str) -> Result<String, String> {
    v.get(key)
        .and_then(|x| x.as_str())
        .map(String::from)
        .ok_or_else(|| format!("missing field {key}"))
}

pub(crate) fn opt_s(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(|x| x.as_str()).map(String::from)
}

pub(crate) fn oid_ext(repo: &Repository, value: &str) -> Result<Oid, String> {
    Oid::from_str_ext(value, repo.object_format()).map_err(|e| format!("invalid oid {value}: {e}"))
}

pub(crate) fn object_format(value: &str) -> Result<ObjectFormat, String> {
    match value {
        "sha1" => Ok(ObjectFormat::Sha1),
        "sha256" => Ok(ObjectFormat::Sha256),
        other => Err(format!("unsupported object format: {other}")),
    }
}

/// The hash of an object for an explicit Git object format.
pub(crate) fn object_oid_for_format(format: ObjectFormat, kind: &str, content: &[u8]) -> Oid {
    use std::io::Write;
    let mut header_buf = [0u8; 64];
    let header_len = {
        let mut cursor = std::io::Cursor::new(&mut header_buf[..]);
        let _ = write!(&mut cursor, "{} {}\0", kind, content.len());
        cursor.position() as usize
    };
    let header = &header_buf[..header_len];
    match format {
        ObjectFormat::Sha1 => {
            let mut hasher = Sha1::new();
            hasher.update(header);
            hasher.update(content);
            let digest = hasher.finalize();
            Oid::from_bytes(&digest).expect("digest length matches the object format")
        }
        ObjectFormat::Sha256 => {
            let mut hasher = Sha256::new();
            hasher.update(header);
            hasher.update(content);
            let digest = hasher.finalize();
            Oid::from_bytes(&digest).expect("digest length matches the object format")
        }
    }
}

/// The hash of an object for the store's object format.
pub(crate) fn object_oid(repo: &Repository, kind: &str, content: &[u8]) -> Oid {
    object_oid_for_format(repo.object_format(), kind, content)
}

/// The loose-object path of a blob in the store, or None when the oid
/// length does not match the store format.
pub(crate) fn loose_path(repo: &Repository, oid: Oid) -> Option<PathBuf> {
    let hex = oid.to_string();
    if hex.len() < 3 {
        return None;
    }
    Some(repo.path().join("objects").join(&hex[0..2]).join(&hex[2..]))
}

/// True when the store already owns the loose object for `oid`. The check
/// intentionally ignores alternates and packs: only a canonical loose file
/// proves local ownership, matching the transaction write path.
pub(crate) fn store_owns_oid(repo: &Repository, oid: Oid) -> bool {
    loose_path(repo, oid).is_some_and(|path| {
        std::fs::symlink_metadata(&path).is_ok_and(|metadata| metadata.file_type().is_file())
    })
}

/// Decode a Git path that must be valid UTF-8. Non-UTF8 paths fail the
/// operation instead of being dropped or forged as empty.
pub(crate) fn require_utf8_git_path<E>(
    path: Result<&str, E>,
    what: &str,
) -> Result<String, String> {
    path.map(String::from)
        .map_err(|_| format!("a {what} path is not valid UTF-8"))
}

/// Decode a filesystem path that must be valid UTF-8. A missing or
/// non-UTF8 path fails the operation instead of being forged as empty.
pub(crate) fn require_utf8_rel_path(path: Option<&Path>, what: &str) -> Result<String, String> {
    path.and_then(Path::to_str)
        .map(String::from)
        .ok_or_else(|| format!("a {what} path is not valid UTF-8"))
}

/// Decode Git index/status bytes that must be valid UTF-8.
pub(crate) fn require_utf8_path_bytes(path: Vec<u8>, what: &str) -> Result<String, String> {
    String::from_utf8(path).map_err(|_| format!("a {what} path is not valid UTF-8"))
}

#[cfg(test)]
mod utf8_path_tests {
    use super::{require_utf8_git_path, require_utf8_path_bytes, require_utf8_rel_path};
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    #[test]
    fn git_path_rejects_invalid_utf8() {
        let err = String::from_utf8(vec![0xff]).unwrap_err().utf8_error();
        assert_eq!(
            require_utf8_git_path(Err(err), "status").unwrap_err(),
            "a status path is not valid UTF-8"
        );
        assert_eq!(
            require_utf8_git_path::<std::str::Utf8Error>(Ok("ok.txt"), "status").unwrap(),
            "ok.txt"
        );
    }

    #[test]
    fn rel_path_rejects_missing_and_non_utf8() {
        assert_eq!(
            require_utf8_rel_path(None, "diff").unwrap_err(),
            "a diff path is not valid UTF-8"
        );
        assert_eq!(
            require_utf8_rel_path(Some(Path::new("ok.txt")), "diff").unwrap(),
            "ok.txt"
        );
        let path = Path::new(OsStr::from_bytes(b"bad\xff.txt"));
        assert_eq!(
            require_utf8_rel_path(Some(path), "diff").unwrap_err(),
            "a diff path is not valid UTF-8"
        );
    }

    #[test]
    fn path_bytes_reject_invalid_utf8() {
        assert_eq!(
            require_utf8_path_bytes(b"bad\xff.txt".to_vec(), "tracked").unwrap_err(),
            "a tracked path is not valid UTF-8"
        );
        assert_eq!(
            require_utf8_path_bytes(b"ok.txt".to_vec(), "tracked").unwrap(),
            "ok.txt"
        );
    }
}

/// True when a path has no absolute or parent segments.
pub(crate) fn is_safe_relative(path: &str) -> bool {
    !path.is_empty()
        && path != "."
        && !path.starts_with('/')
        && !path.split(['/', '\\']).any(|seg| seg == "..")
}

/// Open a repository from an arbitrary folder. Searches upward, like the
/// git CLI does.
pub(crate) fn open_repo(root: &Path) -> Result<Repository, String> {
    let root = normalize_system_alias_path(root, "repository root")?;
    Repository::open_ext(&root, RepositoryOpenFlags::empty(), None::<&str>)
        .map_err(|e| format!("open source repository failed: {e}"))
}

/// True when a path contains a `.git` segment (a nested repository).
pub(crate) fn has_git_segment(path: &str) -> bool {
    path.split('/').any(|seg| seg == ".git")
}

/// Stable identity and capture-relevant metadata read from a descriptor or
/// descriptor-relative path. ctime closes the restored-mtime rewrite gap;
/// mode includes both the file type and executable bits used by state trees.

pub(crate) fn stat_at(parent: RawFd, name: &CStr) -> io::Result<FileIdentity> {
    let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
    let rc = unsafe {
        libc::fstatat(
            parent,
            name.as_ptr(),
            st.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc == -1 {
        Err(io::Error::last_os_error())
    } else {
        let st = unsafe { st.assume_init() };
        Ok(FileIdentity::from_stat(&st))
    }
}

/// `fstatat(2)` metadata plus the current owner.  The retained-root bootstrap
/// must establish ownership from the same descriptor-relative lookup used for
/// the type/identity check; a separate pathname `metadata` call would reopen
/// the mutable leaf between those decisions.
pub(crate) fn stat_at_owned(parent: RawFd, name: &CStr) -> io::Result<(FileIdentity, u64)> {
    let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
    let rc = unsafe {
        libc::fstatat(
            parent,
            name.as_ptr(),
            st.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc == -1 {
        Err(io::Error::last_os_error())
    } else {
        let st = unsafe { st.assume_init() };
        Ok((FileIdentity::from_stat(&st), st.st_uid as u64))
    }
}

pub(crate) fn stat_file(file: &fs::File) -> io::Result<FileIdentity> {
    let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
    let rc = unsafe { libc::fstat(file.as_raw_fd(), st.as_mut_ptr()) };
    if rc == -1 {
        Err(io::Error::last_os_error())
    } else {
        let st = unsafe { st.assume_init() };
        Ok(FileIdentity::from_stat(&st))
    }
}

/// Descriptor metadata plus owner for a root/child opened with `O_NOFOLLOW`.
pub(crate) fn stat_file_owned(file: &fs::File) -> io::Result<(FileIdentity, u64)> {
    let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
    let rc = unsafe { libc::fstat(file.as_raw_fd(), st.as_mut_ptr()) };
    if rc == -1 {
        Err(io::Error::last_os_error())
    } else {
        let st = unsafe { st.assume_init() };
        Ok((FileIdentity::from_stat(&st), st.st_uid as u64))
    }
}

/// `fstatat(2)` metadata for a private publication pathname. Keep the link
/// count and owner alongside the ordinary identity so a hardlink or pathname
/// replacement cannot pass a dev/ino-only check during metadata publication.

pub(crate) fn open_at(parent: RawFd, name: &CStr, flags: libc::c_int) -> io::Result<fs::File> {
    let fd = unsafe { libc::openat(parent, name.as_ptr(), flags) };
    if fd == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { fs::File::from_raw_fd(fd) })
    }
}

pub(crate) fn open_at_mode(
    parent: RawFd,
    name: &CStr,
    flags: libc::c_int,
    mode: libc::mode_t,
) -> io::Result<fs::File> {
    let fd = unsafe { libc::openat(parent, name.as_ptr(), flags, mode as libc::c_uint) };
    if fd == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { fs::File::from_raw_fd(fd) })
    }
}

pub(crate) fn missing_path(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ENOTDIR))
}

/// Bounded `readlinkat(2)` for a descriptor-relative symlink.
pub(crate) fn read_link_at(parent: RawFd, name: &CStr) -> io::Result<Vec<u8>> {
    let mut bytes = vec![0u8; PROMOTION_PATH_MAX_BYTES + 1];
    let len = unsafe {
        libc::readlinkat(
            parent,
            name.as_ptr(),
            bytes.as_mut_ptr().cast::<libc::c_char>(),
            bytes.len(),
        )
    };
    if len == -1 {
        return Err(io::Error::last_os_error());
    }
    let len = len as usize;
    if len > PROMOTION_PATH_MAX_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "promotion symlink target exceeds its bounded path budget",
        ));
    }
    bytes.truncate(len);
    Ok(bytes)
}

/// Open an absolute directory one component at a time without following a
/// symlink in the directory chain.  The returned descriptor is the capability
/// used by the capture boundary; callers must retain it for the whole
/// operation instead of resolving the pathname again.
pub(crate) fn open_absolute_directory_nofollow(
    path: &Path,
    field: &str,
) -> Result<fs::File, String> {
    let path = normalize_system_alias_path(path, field)?;
    open_absolute_directory_nofollow_raw(&path, field)
}

/// Normalize the one macOS system spelling that cannot be opened with
/// `O_NOFOLLOW`: `/var` is a fixed symlink to `/private/var`.  The native
/// boundary must not turn this into general symlink traversal, so only that
/// exact root link target is accepted; all other symlink components continue
/// through the descriptor walk and fail closed.
pub(crate) fn normalize_system_alias_path(path: &Path, field: &str) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err(format!("{field} must be an absolute path"));
    }

    #[cfg(target_os = "macos")]
    {
        let mut components = path.components();
        if !matches!(components.next(), Some(Component::RootDir)) {
            return Err(format!("{field} must be an absolute path"));
        }
        let Some(Component::Normal(first)) = components.next() else {
            return Ok(path.to_path_buf());
        };
        if first.to_str() != Some("var") {
            return Ok(path.to_path_buf());
        }

        // `symlink_metadata` intentionally inspects `/var` itself.  Do not
        // canonicalize an arbitrary caller path: that would silently admit a
        // user-controlled symlink chain into the trusted descriptor boundary.
        let alias = Path::new("/var");
        let metadata = fs::symlink_metadata(alias)
            .map_err(|error| format!("inspect macOS /var alias failed: {error}"))?;
        if !metadata.file_type().is_symlink() {
            return Ok(path.to_path_buf());
        }
        let target = fs::read_link(alias)
            .map_err(|error| format!("read macOS /var alias failed: {error}"))?;
        if target != Path::new("private/var") && target != Path::new("/private/var") {
            return Err(format!(
                "{field} contains an unsupported /var symlink target"
            ));
        }

        let mut normalized = PathBuf::from("/private/var");
        for component in components {
            normalized.push(component.as_os_str());
        }
        Ok(normalized)
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = field;
        Ok(path.to_path_buf())
    }
}

pub(crate) fn open_absolute_directory_nofollow_raw(
    path: &Path,
    field: &str,
) -> Result<fs::File, String> {
    if !path.is_absolute() {
        return Err(format!("{field} must be an absolute path"));
    }
    let mut current = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open("/")
        .map_err(|error| format!("open {field} root failed: {error}"))?;
    for component in path.components() {
        let Component::Normal(name) = component else {
            if matches!(component, Component::RootDir) {
                continue;
            }
            return Err(format!("{field} must not contain . or .. components"));
        };
        let name = CString::new(name.to_string_lossy().as_bytes())
            .map_err(|_| format!("{field} contains an invalid path component"))?;
        current = open_at(
            current.as_raw_fd(),
            &name,
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
        .map_err(|error| format!("open {field} component failed: {error}"))?;
    }
    let identity = stat_file(&current).map_err(|error| format!("fstat {field} failed: {error}"))?;
    if !identity.is_dir() {
        return Err(format!("{field} is not a directory"));
    }
    Ok(current)
}

/// Directory metadata changes when children are added or removed.  A
/// descriptor-bound directory identity therefore uses only the object identity
/// and type, while regular-file identities retain the complete stat tuple.
pub(crate) fn same_directory_identity(left: FileIdentity, right: FileIdentity) -> bool {
    left.dev == right.dev && left.ino == right.ino && left.is_dir() && right.is_dir()
}

pub(crate) fn open_relative_directory(
    root: &fs::File,
    relative: &Path,
    field: &str,
) -> Result<fs::File, String> {
    let mut current = root
        .try_clone()
        .map_err(|error| format!("clone {field} descriptor failed: {error}"))?;
    for component in relative.components() {
        let Component::Normal(name) = component else {
            if matches!(component, Component::CurDir) {
                continue;
            }
            return Err(format!("{field} contains an unsafe relative component"));
        };
        let name = CString::new(name.to_string_lossy().as_bytes())
            .map_err(|_| format!("{field} contains an invalid path component"))?;
        current = open_at(
            current.as_raw_fd(),
            &name,
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
        .map_err(|error| format!("open {field} component failed: {error}"))?;
    }
    let identity = stat_file(&current).map_err(|error| format!("fstat {field} failed: {error}"))?;
    if !identity.is_dir() {
        return Err(format!("{field} is not a directory"));
    }
    Ok(current)
}
