use std::fs::{File, Metadata, Permissions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt, chown};
use std::path::Path;

const FILE_MODE: u32 = 0o644;
const EXECUTABLE_MODE: u32 = 0o755;
const FLUSH: bool = !cfg!(test);

pub(crate) fn failed(action: &str, path: &Path) -> impl FnOnce(std::io::Error) -> String {
    move |error| format!("could not {action} {}: {error}", path.display())
}

pub(crate) fn write(path: &Path, bytes: impl AsRef<[u8]>) -> Result<(), String> {
    let replaced = std::fs::metadata(path).ok();
    let mode = replaced.as_ref().map_or(FILE_MODE, Metadata::mode);
    replace(path, bytes.as_ref(), replaced.as_ref(), mode)
}

pub(crate) fn write_executable(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let replaced = std::fs::metadata(path).ok();
    replace(path, bytes, replaced.as_ref(), EXECUTABLE_MODE)
}

pub(crate) fn copy(from: &Path, to: &Path) -> Result<(), String> {
    let source = std::fs::metadata(from).map_err(failed("read", from))?;
    let bytes = std::fs::read(from).map_err(failed("read", from))?;
    replace(to, &bytes, Some(&source), source.mode())
}

fn replace(path: &Path, bytes: &[u8], owner: Option<&Metadata>, mode: u32) -> Result<(), String> {
    #[cfg(test)]
    crate::test_support::moment();
    create_parent(path)?;
    let mut staged = path.as_os_str().to_owned();
    staged.push(".next");
    let staged = Path::new(&staged);
    let stage = || -> std::io::Result<()> {
        if staged.exists() {
            std::fs::remove_file(staged)?;
        }
        let mut file = File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(staged)?;
        if let Some(owner) = owner {
            keep_owner(staged, owner)?;
        }
        std::fs::set_permissions(staged, Permissions::from_mode(mode & 0o7777))?;
        file.write_all(bytes)?;
        if FLUSH {
            file.sync_all()?;
        }
        std::fs::rename(staged, path)?;
        match path.parent() {
            Some(parent) if FLUSH => File::open(parent)?.sync_all(),
            _ => Ok(()),
        }
    };
    stage().map_err(|error| {
        let _ = std::fs::remove_file(staged);
        failed("write", path)(error)
    })
}

pub(crate) fn remove(path: &Path) -> Result<(), String> {
    #[cfg(test)]
    crate::test_support::moment();
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(failed("remove", path)(error))
        }
        _ => Ok(()),
    }
}

pub(crate) fn lock(path: &Path) -> Result<File, String> {
    create_parent(path)?;
    let file = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)
        .map_err(failed("open", path))?;
    file.lock().map_err(failed("lock", path))?;
    Ok(file)
}

pub(crate) fn create_parent(path: &Path) -> Result<(), String> {
    match path.parent() {
        Some(parent) => std::fs::create_dir_all(parent).map_err(failed("create", parent)),
        None => Ok(()),
    }
}

pub(crate) fn keep_metadata(path: &Path, source: &Metadata) -> std::io::Result<()> {
    keep_owner(path, source)?;
    std::fs::set_permissions(path, source.permissions())
}

fn keep_owner(path: &Path, source: &Metadata) -> std::io::Result<()> {
    let current = std::fs::metadata(path)?;
    if (current.uid(), current.gid()) == (source.uid(), source.gid()) {
        return Ok(());
    }
    chown(path, Some(source.uid()), Some(source.gid()))
}

pub(crate) fn sync() {
    #[cfg(test)]
    crate::test_support::syncing();
    if FLUSH {
        // SAFETY: `sync` takes no arguments and cannot fail.
        unsafe { libc::sync() }
    }
}
