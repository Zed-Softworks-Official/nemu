//! The Home's file stores beside the database, and the adapter containers
//! that write them.

use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::payload::{EntryKind, Owner, PayloadReader, PayloadWriter};

/// An adapter whose Commands Core queues while its container is paused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Adapter {
    Zigbee,
    Matter,
}

/// One store: a directory under the Controller directory, and the service
/// paused while it is copied.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Store {
    pub name: &'static str,
    pub dir: &'static str,
    pub service: Option<&'static str>,
    pub adapter: Option<Adapter>,
}

/// Every file store in a Home backup. The database is the other store.
pub const STORES: &[Store] = &[
    Store {
        name: "identity",
        dir: "identity",
        service: None,
        adapter: None,
    },
    Store {
        name: "zigbee2mqtt",
        dir: "zigbee2mqtt",
        service: Some("zigbee2mqtt"),
        adapter: Some(Adapter::Zigbee),
    },
    Store {
        name: "matter",
        dir: "volumes/matter",
        service: Some("nemu-matter"),
        adapter: Some(Adapter::Matter),
    },
    Store {
        name: "mosquitto",
        dir: "mosquitto/data",
        service: Some("mosquitto"),
        adapter: None,
    },
];

/// Services a restore stops while it replaces the stores: everything that
/// writes them, and Core.
pub const RESTORE_STOPS: &[&str] = &["nemu-core", "nemu-matter", "zigbee2mqtt", "mosquitto"];

const SET_ASIDE_DIR: &str = "archiver/before-restore";

pub(crate) fn store_named(name: &str) -> Option<&'static Store> {
    STORES.iter().find(|store| store.name == name)
}

/// Writes a store's tree into the payload, as `<store>/<relative path>`.
pub(crate) fn copy_store<W: Write>(
    writer: &mut PayloadWriter<W>,
    controller_dir: &Path,
    store: &Store,
) -> io::Result<()> {
    let root = controller_dir.join(store.dir);
    if fs::symlink_metadata(&root).is_err() {
        return Ok(());
    }
    copy_entry(writer, &root, store.name)
}

fn copy_entry<W: Write>(writer: &mut PayloadWriter<W>, path: &Path, name: &str) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    let owner = Owner {
        mode: meta.mode(),
        uid: meta.uid(),
        gid: meta.gid(),
    };
    if meta.file_type().is_symlink() {
        let target = fs::read_link(path)?;
        return writer.link(name, &target.to_string_lossy());
    }
    if meta.is_file() {
        let mut file = fs::File::open(path)?;
        return writer.file(name, owner, &mut file);
    }
    if !meta.is_dir() {
        return Ok(());
    }
    writer.dir(name, owner)?;
    let mut children: Vec<_> = fs::read_dir(path)?
        .map(|entry| entry.map(|entry| entry.file_name()))
        .collect::<Result<_, _>>()?;
    children.sort();
    for child in children {
        let child_name = format!("{name}/{}", child.to_string_lossy());
        copy_entry(writer, &path.join(&child), &child_name)?;
    }
    Ok(())
}

/// Writes one file, directory or link entry under its store. An archive is
/// untrusted until it is restored, so the entry never goes through a link
/// (not even one the archive planted itself), never keeps a setuid, setgid
/// or sticky bit, and is owned as the store's root was in the Home being
/// replaced, not as the archive says.
pub(crate) fn write_entry<R: Read>(
    reader: &mut PayloadReader<R>,
    controller_dir: &Path,
    path: &str,
    kind: &EntryKind,
) -> io::Result<()> {
    let (store_name, rest) = path.split_once('/').unwrap_or((path, ""));
    let store = store_named(store_name).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unknown store {store_name}"),
        )
    })?;
    let root = controller_dir.join(store.dir);
    let target = refuse_links(&root, rest)?;
    let (uid, gid) = store_owner(controller_dir, store)?;
    match kind {
        EntryKind::Dir(owner) => {
            if fs::symlink_metadata(&target).is_err() {
                fs::create_dir(&target)?;
            }
            fs::set_permissions(&target, fs::Permissions::from_mode(owner.mode & 0o777))?;
            chown(&target, uid, gid)
        }
        EntryKind::File(owner) => {
            let mut file = fs::File::options()
                .write(true)
                .create_new(true)
                .custom_flags(libc::O_NOFOLLOW)
                .mode(0o600)
                .open(&target)?;
            io::copy(&mut reader.data(), &mut file)?;
            file.set_permissions(fs::Permissions::from_mode(owner.mode & 0o777))?;
            file.sync_all()?;
            chown(&target, uid, gid)
        }
        EntryKind::Link(link) => {
            std::os::unix::fs::symlink(link, &target)?;
            chown(&target, uid, gid)
        }
        EntryKind::Dump => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "a database dump is not a file",
        )),
    }
}

/// The path of `rest` under the store's `root`, once no part of it (the
/// root, a directory on the way, or the entry itself) is a link. Missing
/// directories on the way are made, as real directories.
fn refuse_links(root: &Path, rest: &str) -> io::Result<PathBuf> {
    let through_link = || {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "the backup writes through a link",
        )
    };
    let parts: Vec<&str> = if rest.is_empty() {
        Vec::new()
    } else {
        rest.split('/').collect()
    };
    if let Some(parent) = root.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut path = root.to_path_buf();
    for (index, part) in std::iter::once("").chain(parts.iter().copied()).enumerate() {
        if !part.is_empty() {
            path.push(part);
        }
        let last = index == parts.len();
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() => return Err(through_link()),
            Ok(meta) if !last && !meta.is_dir() => return Err(through_link()),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if !last {
                    fs::create_dir(&path)?;
                }
            }
            Err(error) => return Err(error),
        }
    }
    Ok(path)
}

/// Who owns a restored store's entries: whoever owned its root in the Home
/// being replaced, or the directory it lives in when it had none.
fn store_owner(controller_dir: &Path, store: &Store) -> io::Result<(u32, u32)> {
    let aside = set_aside_path(controller_dir, store);
    let meta = match fs::symlink_metadata(&aside) {
        Ok(meta) => meta,
        Err(_) => {
            let live = controller_dir.join(store.dir);
            fs::metadata(live.parent().unwrap_or(controller_dir))?
        }
    };
    Ok((meta.uid(), meta.gid()))
}

fn chown(path: &Path, uid: u32, gid: u32) -> io::Result<()> {
    // SAFETY: `geteuid` takes no arguments and cannot fail.
    if unsafe { libc::geteuid() } != 0 {
        return Ok(());
    }
    std::os::unix::fs::lchown(path, Some(uid), Some(gid))
}

fn set_aside_path(controller_dir: &Path, store: &Store) -> PathBuf {
    controller_dir.join(SET_ASIDE_DIR).join(store.name)
}

/// Where a store that did not exist is marked as set aside, so a rollback
/// knows to remove what the restore wrote there.
fn absent_marker(controller_dir: &Path, store: &Store) -> PathBuf {
    controller_dir
        .join(SET_ASIDE_DIR)
        .join(format!("{}.absent", store.name))
}

/// Moves a store out of the way of a restore. A store that does not exist
/// is set aside as absent.
pub(crate) fn set_aside(controller_dir: &Path, store: &Store) -> io::Result<()> {
    let aside = set_aside_path(controller_dir, store);
    let absent = absent_marker(controller_dir, store);
    if fs::symlink_metadata(&aside).is_ok() || fs::symlink_metadata(&absent).is_ok() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("{} is left from an earlier restore", aside.display()),
        ));
    }
    fs::create_dir_all(controller_dir.join(SET_ASIDE_DIR))?;
    let live = controller_dir.join(store.dir);
    if fs::symlink_metadata(&live).is_err() {
        return fs::File::create(absent)?.sync_all();
    }
    fs::rename(live, aside)
}

/// Removes what a restore wrote and brings back the store it set aside.
/// Safe to run again after it stopped partway: once the store is back,
/// nothing is set aside for it, and it does nothing.
pub(crate) fn bring_back(controller_dir: &Path, store: &Store) -> io::Result<()> {
    let live = controller_dir.join(store.dir);
    let aside = set_aside_path(controller_dir, store);
    let absent = absent_marker(controller_dir, store);
    if fs::symlink_metadata(&aside).is_ok() {
        remove(&live)?;
        if let Some(parent) = live.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::rename(aside, live)
    } else if fs::symlink_metadata(&absent).is_ok() {
        remove(&live)?;
        fs::remove_file(absent)
    } else {
        Ok(())
    }
}

/// Deletes the stores set aside, once the restored Home is healthy.
pub(crate) fn discard_set_aside(controller_dir: &Path) -> io::Result<()> {
    remove(&controller_dir.join(SET_ASIDE_DIR))
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}
