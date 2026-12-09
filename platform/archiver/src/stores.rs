use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::payload::{EntryKind, Owner, PayloadReader, PayloadWriter};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Adapter {
    Zigbee,
    Matter,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Store {
    pub name: &'static str,
    pub dir: &'static str,
    pub service: Option<&'static str>,
    pub adapter: Option<Adapter>,
}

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

pub const RESTORE_STOPS: &[&str] = &["nemu-core", "nemu-matter", "zigbee2mqtt", "mosquitto"];

const SET_ASIDE_DIR: &str = "archiver/before-restore";

pub(crate) fn store_named(name: &str) -> Option<&'static Store> {
    STORES.iter().find(|store| store.name == name)
}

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
    if meta.is_file() && is_zigbee_configuration(name) {
        let configuration = without_mqtt_login(&fs::read_to_string(path)?);
        return writer.file(name, owner, &mut configuration.as_bytes());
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

fn absent_marker(controller_dir: &Path, store: &Store) -> PathBuf {
    controller_dir
        .join(SET_ASIDE_DIR)
        .join(format!("{}.absent", store.name))
}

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

fn is_zigbee_configuration(name: &str) -> bool {
    name.strip_prefix("zigbee2mqtt/")
        .is_some_and(|file| !file.contains('/') && file.ends_with(".yaml"))
}
const MQTT_LOGIN_KEYS: [&str; 2] = ["user:", "password:"];

pub(crate) fn without_mqtt_login(configuration: &str) -> String {
    let mut kept = Vec::new();
    let mut in_mqtt = false;
    let mut child_indent = None;
    for line in configuration.split_inclusive('\n') {
        let indent = line.len() - line.trim_start_matches(' ').len();
        let content = line.trim();
        if indent == 0 && !content.is_empty() {
            in_mqtt = content == "mqtt:";
            child_indent = None;
        } else if in_mqtt && !content.is_empty() {
            let child = *child_indent.get_or_insert(indent);
            if indent == child && MQTT_LOGIN_KEYS.iter().any(|key| content.starts_with(key)) {
                continue;
            }
        }
        kept.push(line);
    }
    kept.concat()
}

#[cfg(test)]
mod tests {
    use super::without_mqtt_login;

    #[test]
    fn the_zigbee_configuration_loses_its_mqtt_login_and_keeps_the_rest() {
        let configuration = "\
homeassistant:
  enabled: false
mqtt:
  base_topic: zigbee2mqtt
  server: mqtt://mosquitto:1883
  user: zigbee2mqtt
  password: not-a-real-password
  client_id: z2m
serial:
  port: /dev/ttyACM0
devices:
  '0x01':
    friendly_name: Lamp
    password: not-mqtt
";

        assert_eq!(
            without_mqtt_login(configuration),
            "\
homeassistant:
  enabled: false
mqtt:
  base_topic: zigbee2mqtt
  server: mqtt://mosquitto:1883
  client_id: z2m
serial:
  port: /dev/ttyACM0
devices:
  '0x01':
    friendly_name: Lamp
    password: not-mqtt
"
        );
    }

    #[test]
    fn a_zigbee_configuration_without_a_login_is_unchanged() {
        let configuration = "mqtt:\n  base_topic: zigbee2mqtt\nserial:\n  port: /dev/ttyACM0";

        assert_eq!(without_mqtt_login(configuration), configuration);
    }
}
