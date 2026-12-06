//! The Home's file stores beside the database, and the adapter containers
//! that write them.

use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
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

/// Writes one file, directory or link entry under its store.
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
    let mut target = controller_dir.join(store.dir);
    if !rest.is_empty() {
        target.push(rest);
    }
    match kind {
        EntryKind::Dir(owner) => {
            fs::create_dir_all(&target)?;
            fs::set_permissions(&target, fs::Permissions::from_mode(owner.mode & 0o7777))?;
            chown(&target, *owner)
        }
        EntryKind::File(owner) => {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut file = fs::File::create(&target)?;
            io::copy(&mut reader.data(), &mut file)?;
            file.sync_all()?;
            fs::set_permissions(&target, fs::Permissions::from_mode(owner.mode & 0o7777))?;
            chown(&target, *owner)
        }
        EntryKind::Link(link) => {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            std::os::unix::fs::symlink(link, &target)
        }
        EntryKind::Dump => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "a database dump is not a file",
        )),
    }
}

fn chown(path: &Path, owner: Owner) -> io::Result<()> {
    // SAFETY: `geteuid` takes no arguments and cannot fail.
    if unsafe { libc::geteuid() } != 0 {
        return Ok(());
    }
    std::os::unix::fs::lchown(path, Some(owner.uid), Some(owner.gid))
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
