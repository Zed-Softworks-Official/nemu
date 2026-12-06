//! The plaintext inside a Home backup: a sequence of entries, each a
//! directory, a file, a symlink or the database dump. Data is framed in
//! pieces, so an entry of unknown length (the dump) streams too.
//!
//! ```text
//! entry  = kind u8 | path (u16 length | UTF-8) | body
//! dir    = mode u32 | uid u32 | gid u32
//! file   = mode u32 | uid u32 | gid u32 | data
//! link   = target (u16 length | UTF-8)
//! dump   = data
//! data   = (u32 length > 0 | bytes)* | u32 0
//! end    = kind 0
//! ```

use std::io::{self, Read, Write};
use std::path::{Component, Path};

const END: u8 = 0;
const DIR: u8 = 1;
const FILE: u8 = 2;
const LINK: u8 = 3;
const DUMP: u8 = 4;
const PIECE: usize = 64 * 1024;

/// Ownership and permissions of a file or directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Owner {
    pub(crate) mode: u32,
    pub(crate) uid: u32,
    pub(crate) gid: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum EntryKind {
    Dir(Owner),
    File(Owner),
    Link(String),
    Dump,
}

pub(crate) struct PayloadWriter<W: Write> {
    inner: W,
}

impl<W: Write> PayloadWriter<W> {
    pub(crate) fn new(inner: W) -> Self {
        Self { inner }
    }

    pub(crate) fn dir(&mut self, path: &str, owner: Owner) -> io::Result<()> {
        self.head(DIR, path)?;
        self.owner(owner)
    }

    pub(crate) fn file(&mut self, path: &str, owner: Owner, data: &mut dyn Read) -> io::Result<()> {
        self.head(FILE, path)?;
        self.owner(owner)?;
        self.data(data)
    }

    pub(crate) fn link(&mut self, path: &str, target: &str) -> io::Result<()> {
        self.head(LINK, path)?;
        self.text(target)
    }

    /// Starts the database dump. Write it to the returned writer, then call
    /// [`DataWriter::end`].
    pub(crate) fn dump(&mut self, name: &str) -> io::Result<DataWriter<'_, W>> {
        self.head(DUMP, name)?;
        Ok(DataWriter {
            inner: &mut self.inner,
        })
    }

    pub(crate) fn finish(mut self) -> io::Result<W> {
        self.inner.write_all(&[END])?;
        Ok(self.inner)
    }

    fn head(&mut self, kind: u8, path: &str) -> io::Result<()> {
        self.inner.write_all(&[kind])?;
        self.text(path)
    }

    fn text(&mut self, text: &str) -> io::Result<()> {
        let length = u16::try_from(text.len())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path is too long"))?;
        self.inner.write_all(&length.to_be_bytes())?;
        self.inner.write_all(text.as_bytes())
    }

    fn owner(&mut self, owner: Owner) -> io::Result<()> {
        self.inner.write_all(&owner.mode.to_be_bytes())?;
        self.inner.write_all(&owner.uid.to_be_bytes())?;
        self.inner.write_all(&owner.gid.to_be_bytes())
    }

    fn data(&mut self, data: &mut dyn Read) -> io::Result<()> {
        let mut writer = DataWriter {
            inner: &mut self.inner,
        };
        io::copy(data, &mut writer)?;
        writer.end()
    }
}

/// Frames what is written to it as data pieces.
pub(crate) struct DataWriter<'a, W: Write> {
    inner: &'a mut W,
}

impl<W: Write> DataWriter<'_, W> {
    pub(crate) fn end(self) -> io::Result<()> {
        self.inner.write_all(&0u32.to_be_bytes())
    }
}

impl<W: Write> Write for DataWriter<'_, W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.is_empty() {
            return Ok(0);
        }
        let taken = bytes.len().min(PIECE);
        self.inner.write_all(&(taken as u32).to_be_bytes())?;
        self.inner.write_all(&bytes[..taken])?;
        Ok(taken)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

pub(crate) struct PayloadReader<R: Read> {
    inner: R,
}

impl<R: Read> PayloadReader<R> {
    pub(crate) fn new(inner: R) -> Self {
        Self { inner }
    }

    /// The next entry's path and kind. `None` at the end. A file or dump's
    /// data must be read with [`PayloadReader::data`] before the next entry.
    pub(crate) fn next(&mut self) -> io::Result<Option<(String, EntryKind)>> {
        let mut kind = [0u8; 1];
        self.inner.read_exact(&mut kind)?;
        if kind[0] == END {
            return Ok(None);
        }
        let path = self.text()?;
        let entry = match kind[0] {
            DIR => EntryKind::Dir(self.owner()?),
            FILE => EntryKind::File(self.owner()?),
            LINK => EntryKind::Link(self.text()?),
            DUMP => EntryKind::Dump,
            _ => return Err(invalid("unknown entry")),
        };
        if !matches!(entry, EntryKind::Dump) && !safe_relative(&path) {
            return Err(invalid("entry path leaves its store"));
        }
        Ok(Some((path, entry)))
    }

    /// The current entry's data.
    pub(crate) fn data(&mut self) -> DataReader<'_, R> {
        DataReader {
            inner: &mut self.inner,
            left: 0,
            done: false,
        }
    }

    pub(crate) fn into_inner(self) -> R {
        self.inner
    }

    fn text(&mut self) -> io::Result<String> {
        let mut length = [0u8; 2];
        self.inner.read_exact(&mut length)?;
        let mut bytes = vec![0u8; u16::from_be_bytes(length) as usize];
        self.inner.read_exact(&mut bytes)?;
        String::from_utf8(bytes).map_err(|_| invalid("entry path is not UTF-8"))
    }

    fn owner(&mut self) -> io::Result<Owner> {
        let mut bytes = [0u8; 12];
        self.inner.read_exact(&mut bytes)?;
        let word = |at: usize| u32::from_be_bytes(bytes[at..at + 4].try_into().expect("4 bytes"));
        Ok(Owner {
            mode: word(0),
            uid: word(4),
            gid: word(8),
        })
    }
}

/// Reads one entry's data pieces, ending at the empty piece.
pub(crate) struct DataReader<'a, R: Read> {
    inner: &'a mut R,
    left: usize,
    done: bool,
}

impl<R: Read> Read for DataReader<'_, R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if self.done || out.is_empty() {
            return Ok(0);
        }
        if self.left == 0 {
            let mut length = [0u8; 4];
            self.inner.read_exact(&mut length)?;
            self.left = u32::from_be_bytes(length) as usize;
            if self.left == 0 {
                self.done = true;
                return Ok(0);
            }
            if self.left > PIECE {
                return Err(invalid("data piece is too large"));
            }
        }
        let wanted = out.len().min(self.left);
        let read = self.inner.read(&mut out[..wanted])?;
        if read == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        self.left -= read;
        Ok(read)
    }
}

/// A relative path with no `..`, root or prefix part.
pub(crate) fn safe_relative(path: &str) -> bool {
    !path.is_empty()
        && Path::new(path)
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_string())
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};

    use super::{EntryKind, Owner, PayloadReader, PayloadWriter, safe_relative};

    const OWNER: Owner = Owner {
        mode: 0o100640,
        uid: 1000,
        gid: 1000,
    };

    #[test]
    fn entries_come_back_in_order_with_their_data() {
        let big = vec![9u8; 150_000];
        let mut writer = PayloadWriter::new(Vec::new());
        writer.dir("zigbee2mqtt", OWNER).unwrap();
        writer
            .file("zigbee2mqtt/database.db", OWNER, &mut big.as_slice())
            .unwrap();
        writer.link("zigbee2mqtt/current", "database.db").unwrap();
        let mut dump = writer.dump("postgres").unwrap();
        dump.write_all(b"COPY devices FROM stdin;").unwrap();
        dump.end().unwrap();
        let bytes = writer.finish().unwrap();

        let mut reader = PayloadReader::new(bytes.as_slice());
        assert_eq!(
            reader.next().unwrap(),
            Some(("zigbee2mqtt".to_string(), EntryKind::Dir(OWNER)))
        );
        assert_eq!(
            reader.next().unwrap(),
            Some((
                "zigbee2mqtt/database.db".to_string(),
                EntryKind::File(OWNER)
            ))
        );
        let mut data = Vec::new();
        reader.data().read_to_end(&mut data).unwrap();
        assert_eq!(data, big);
        assert_eq!(
            reader.next().unwrap(),
            Some((
                "zigbee2mqtt/current".to_string(),
                EntryKind::Link("database.db".to_string())
            ))
        );
        assert_eq!(
            reader.next().unwrap(),
            Some(("postgres".to_string(), EntryKind::Dump))
        );
        let mut dump = String::new();
        reader.data().read_to_string(&mut dump).unwrap();
        assert_eq!(dump, "COPY devices FROM stdin;");
        assert_eq!(reader.next().unwrap(), None);
    }

    #[test]
    fn an_entry_cannot_name_a_path_outside_its_store() {
        assert!(safe_relative("matter/fabric.json"));
        assert!(!safe_relative("../etc/passwd"));
        assert!(!safe_relative("/etc/passwd"));
        assert!(!safe_relative("matter/../../x"));
        assert!(!safe_relative(""));

        let mut writer = PayloadWriter::new(Vec::new());
        writer.dir("../escape", OWNER).unwrap();
        let bytes = writer.finish().unwrap();
        assert!(PayloadReader::new(bytes.as_slice()).next().is_err());
    }
}
