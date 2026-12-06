//! The Home backup archive format (ADR-0049).
//!
//! ```text
//! "NEMUHOME" | u32 header length | header JSON | chunk* | signature
//! chunk = u32 ciphertext length | ChaCha20-Poly1305(plaintext <= 64 KiB)
//! signature = Ed25519(identity key, "nemu home backup signature v1" | SHA-256(all before it))
//! ```
//!
//! The header is readable without a key: it carries everything needed to
//! list a backup. The payload is encrypted to the Backup public key: an
//! ephemeral X25519 key agrees a secret with it, HKDF-SHA256 turns that into
//! the chunk key, and each chunk's nonce is its index plus a last-chunk flag,
//! so reordered, dropped or appended chunks fail. Every chunk authenticates
//! the header too. The header's key check, derived from the same secret but
//! not from the header, tells a wrong key from a damaged header.
//!
//! Anyone can encrypt to a Backup public key, which every header shows, so
//! the archive ends with the Controller's identity-key signature over
//! everything before it (S5). The header names that key; Core checks it
//! derives the header's Controller ID (ADR-0041), and a reader refuses an
//! archive whose signature doesn't verify under it.

use std::io::{self, Read, Write};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use ed25519_dalek::{Signature, Signer as _, SigningKey, VerifyingKey};
use hkdf::Hkdf;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::keys::{BackupPrivateKey, BackupPublicKey, agree, public_of, wipe};

pub const MAGIC: &[u8; 8] = b"NEMUHOME";
pub const FORMAT_VERSION: u32 = 1;
const CHUNK: usize = 64 * 1024;
const TAG: usize = 16;
const MAX_HEADER: u32 = 1024 * 1024;
const KEY_INFO: &[u8] = b"nemu home backup v1";
const KEY_CHECK_INFO: &[u8] = b"nemu home backup key check v1";
const SIGNATURE_LABEL: &[u8] = b"nemu home backup signature v1";
/// An Ed25519 signature.
pub const SIGNATURE_BYTES: usize = 64;

/// The Release a backup was taken on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveRelease {
    pub platform_version: String,
    /// The service image digests of that Release's manifest.
    #[serde(default)]
    pub services: Vec<ServiceImage>,
}

/// One service image of a Release, pinned by digest, as the Updater's
/// manifest names it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceImage {
    pub service: String,
    pub image: String,
    pub digest: String,
}

/// Everything needed to list a backup without decrypting it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveHeader {
    pub format_version: u32,
    pub release: ArchiveRelease,
    /// The Backup key generation that opens it.
    pub key_generation: u32,
    /// Unix seconds.
    pub created_at: u64,
    pub controller_id: String,
    /// The Controller's Ed25519 identity key, base64: the archive's
    /// signature verifies under it, and it derives `controller_id`.
    pub identity_key: String,
    /// The Backup public key of that generation, base64: Core checks a
    /// supplied private key against it before the restore starts.
    pub public_key: String,
    /// That generation's private key wrapped to the Recovery Key (ADR-0050),
    /// base64, when the Home had one: how new hardware opens the backup
    /// with only the Recovery Key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_wrap: Option<String>,
    /// The wrapped key material: the ephemeral X25519 public key and the
    /// HKDF salt, base64.
    pub ephemeral_public_key: String,
    pub salt: String,
    /// Proves a key agrees the chunk secret without depending on the rest
    /// of the header, base64.
    pub key_check: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ArchiveError {
    #[error("not a Home backup")]
    NotAnArchive,
    #[error("Home backup format {0} is not supported")]
    UnsupportedFormat(u32),
    #[error("the Backup key does not open this backup")]
    WrongKey,
    #[error("the backup is damaged")]
    Corrupt,
    #[error("the backup ends early")]
    Truncated,
    #[error("the backup is larger than {0} bytes")]
    TooLarge(u64),
    /// The archive isn't signed by the identity key its header names.
    #[error("the backup is not signed by the Controller it names")]
    BadSignature,
    #[error("{0}")]
    Io(String),
}

impl ArchiveError {
    /// The archive error an I/O error carries, if any.
    pub fn from_io(error: &io::Error) -> Self {
        error
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<ArchiveError>())
            .cloned()
            .unwrap_or_else(|| {
                if error.kind() == io::ErrorKind::UnexpectedEof {
                    ArchiveError::Truncated
                } else {
                    ArchiveError::Io(error.to_string())
                }
            })
    }

    fn into_io(self) -> io::Error {
        io::Error::other(self)
    }
}

/// What the header records about the Home, beside the key material.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeaderFields {
    pub release: ArchiveRelease,
    pub created_at: u64,
    pub controller_id: String,
    /// The Controller's Ed25519 identity public key, which signs it.
    pub identity_key: [u8; 32],
    /// The Backup key generation wrapped to the Recovery Key, if any.
    pub recovery_wrap: Option<Vec<u8>>,
}

/// What the Controller's identity key signs to sign an archive whose bytes
/// before the signature hash to `digest`.
pub fn signed_message(digest: &[u8; 32]) -> Vec<u8> {
    [SIGNATURE_LABEL, digest.as_slice()].concat()
}

/// Signs an archive's digest with the Controller's identity key.
pub type Signer<'a> = dyn FnMut(&[u8; 32]) -> Result<[u8; SIGNATURE_BYTES], String> + 'a;

/// Encrypts as it writes. Nothing is buffered beyond one chunk.
pub struct ArchiveWriter<W: Write> {
    inner: W,
    cipher: ChaCha20Poly1305,
    aad: [u8; 32],
    counter: u64,
    buffer: Vec<u8>,
    written: u64,
    cap: u64,
    digest: Sha256,
}

impl<W: Write> ArchiveWriter<W> {
    /// Writes the header. Fails once more than `cap` bytes would be written.
    pub fn start(
        inner: W,
        fields: HeaderFields,
        recipient: &BackupPublicKey,
        cap: u64,
    ) -> Result<Self, ArchiveError> {
        let mut ephemeral = [0u8; 32];
        rand::rng().fill_bytes(&mut ephemeral);
        let mut salt = [0u8; 32];
        rand::rng().fill_bytes(&mut salt);
        let ephemeral_public = public_of(&ephemeral);
        let shared = agree(&ephemeral, &recipient.key);
        wipe(&mut ephemeral);
        let mut shared = shared.ok_or(ArchiveError::WrongKey)?;
        let header = ArchiveHeader {
            format_version: FORMAT_VERSION,
            release: fields.release,
            key_generation: recipient.generation,
            created_at: fields.created_at,
            controller_id: fields.controller_id,
            identity_key: BASE64.encode(fields.identity_key),
            public_key: BASE64.encode(recipient.key),
            recovery_wrap: fields.recovery_wrap.map(|wrap| BASE64.encode(wrap)),
            ephemeral_public_key: BASE64.encode(ephemeral_public),
            salt: BASE64.encode(salt),
            key_check: BASE64.encode(key_check(&shared, &salt, &ephemeral_public, &recipient.key)),
        };
        let header_bytes =
            serde_json::to_vec(&header).map_err(|error| ArchiveError::Io(error.to_string()))?;
        let length = u32::try_from(header_bytes.len()).map_err(|_| ArchiveError::Corrupt)?;
        let mut prefix = Vec::with_capacity(12 + header_bytes.len());
        prefix.extend_from_slice(MAGIC);
        prefix.extend_from_slice(&length.to_be_bytes());
        prefix.extend_from_slice(&header_bytes);
        let cipher = chunk_cipher(&shared, &salt, &ephemeral_public, &recipient.key);
        wipe(&mut shared);
        let mut writer = Self {
            cipher,
            aad: header_digest(&header_bytes),
            counter: 0,
            buffer: Vec::with_capacity(CHUNK),
            written: 0,
            cap,
            digest: Sha256::new(),
            inner,
        };
        writer.emit(&prefix)?;
        Ok(writer)
    }

    /// Seals the last chunk and signs the archive with `sign`. Returns the
    /// sink and the bytes written.
    pub fn finish(mut self, sign: &mut Signer<'_>) -> Result<(W, u64), ArchiveError> {
        self.seal(true)?;
        let digest: [u8; 32] = self.digest.clone().finalize().into();
        let signature = sign(&digest).map_err(ArchiveError::Io)?;
        self.count(signature.len())?;
        self.inner
            .write_all(&signature)
            .and_then(|()| self.inner.flush())
            .map_err(|error| ArchiveError::from_io(&error))?;
        Ok((self.inner, self.written))
    }

    /// Writes bytes the signature covers.
    fn emit(&mut self, bytes: &[u8]) -> Result<(), ArchiveError> {
        self.count(bytes.len())?;
        self.digest.update(bytes);
        self.inner
            .write_all(bytes)
            .map_err(|error| ArchiveError::from_io(&error))
    }

    fn count(&mut self, bytes: usize) -> Result<(), ArchiveError> {
        self.written = self.written.saturating_add(bytes as u64);
        if self.written > self.cap {
            Err(ArchiveError::TooLarge(self.cap))
        } else {
            Ok(())
        }
    }

    fn seal(&mut self, last: bool) -> Result<(), ArchiveError> {
        let sealed = self
            .cipher
            .encrypt(
                &nonce(self.counter, last),
                Payload {
                    msg: &self.buffer,
                    aad: &self.aad,
                },
            )
            .map_err(|_| ArchiveError::Corrupt)?;
        self.counter += 1;
        self.buffer.clear();
        self.emit(&(sealed.len() as u32).to_be_bytes())?;
        self.emit(&sealed)
    }
}

impl<W: Write> Write for ArchiveWriter<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let room = CHUNK - self.buffer.len();
        let taken = room.min(bytes.len());
        self.buffer.extend_from_slice(&bytes[..taken]);
        if self.buffer.len() == CHUNK {
            self.seal(false).map_err(ArchiveError::into_io)?;
        }
        Ok(taken)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// Reads the header, which needs no key.
pub fn read_header<R: Read + ?Sized>(
    inner: &mut R,
) -> Result<(ArchiveHeader, Vec<u8>), ArchiveError> {
    let mut prefix = [0u8; 12];
    read_exact(inner, &mut prefix[..MAGIC.len()]).map_err(|_| ArchiveError::NotAnArchive)?;
    if &prefix[..MAGIC.len()] != MAGIC {
        return Err(ArchiveError::NotAnArchive);
    }
    read_exact(inner, &mut prefix[MAGIC.len()..])?;
    let length = header_length(&prefix)?;
    let mut bytes = vec![0u8; length];
    read_exact(inner, &mut bytes)?;
    Ok((parse_header(&bytes)?, bytes))
}

/// The header at the start of `prefix`, for a reader that gets an archive
/// in pieces: `None` until the whole header has arrived. Fails as soon as
/// what arrived can't be an archive.
pub fn header_in(prefix: &[u8]) -> Result<Option<(ArchiveHeader, Vec<u8>)>, ArchiveError> {
    let magic = &prefix[..prefix.len().min(MAGIC.len())];
    if !MAGIC.starts_with(magic) {
        return Err(ArchiveError::NotAnArchive);
    }
    let Some(start) = prefix.get(..12) else {
        return Ok(None);
    };
    let length = header_length(start)?;
    let Some(bytes) = prefix.get(12..12 + length) else {
        return Ok(None);
    };
    Ok(Some((parse_header(bytes)?, bytes.to_vec())))
}

fn header_length(start: &[u8]) -> Result<usize, ArchiveError> {
    let length = u32::from_be_bytes(start[8..12].try_into().expect("four bytes"));
    if length > MAX_HEADER {
        return Err(ArchiveError::NotAnArchive);
    }
    Ok(length as usize)
}

fn parse_header(bytes: &[u8]) -> Result<ArchiveHeader, ArchiveError> {
    let version: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| ArchiveError::NotAnArchive)?;
    let format = version
        .get("formatVersion")
        .and_then(serde_json::Value::as_u64)
        .ok_or(ArchiveError::NotAnArchive)?;
    if format != u64::from(FORMAT_VERSION) {
        return Err(ArchiveError::UnsupportedFormat(
            u32::try_from(format).unwrap_or(u32::MAX),
        ));
    }
    let header: ArchiveHeader =
        serde_json::from_value(version).map_err(|_| ArchiveError::NotAnArchive)?;
    let is_key = |text: &str| BASE64.decode(text).is_ok_and(|key| key.len() == 32);
    if !is_key(&header.public_key) || !is_key(&header.identity_key) {
        return Err(ArchiveError::NotAnArchive);
    }
    Ok(header)
}

/// Decrypts as it reads. Fails on a chunk that does not authenticate, and
/// on an archive that ends before its last chunk or carries data after it.
pub struct ArchiveReader<R: Read> {
    inner: R,
    cipher: ChaCha20Poly1305,
    aad: [u8; 32],
    counter: u64,
    plain: Vec<u8>,
    position: usize,
    finished: bool,
    digest: Sha256,
    signer: VerifyingKey,
}

impl<R: Read> ArchiveReader<R> {
    /// Opens the payload after [`read_header`]. Checks the key and decrypts
    /// the first chunk now, so a wrong key or a damaged header fails before
    /// anything else happens.
    pub fn open(
        inner: R,
        header: &ArchiveHeader,
        header_bytes: &[u8],
        key: &BackupPrivateKey,
    ) -> Result<Self, ArchiveError> {
        if header.key_generation != key.generation() {
            return Err(ArchiveError::WrongKey);
        }
        let signer = VerifyingKey::from_bytes(&decode_32(&header.identity_key)?)
            .map_err(|_| ArchiveError::BadSignature)?;
        let ephemeral = decode_32(&header.ephemeral_public_key)?;
        let salt = decode_32(&header.salt)?;
        let kept_check = decode_32(&header.key_check)?;
        let mut shared = key.agree(&ephemeral).ok_or(ArchiveError::WrongKey)?;
        let recipient = key.public_key().key;
        let check = key_check(&shared, &salt, &ephemeral, &recipient);
        let cipher = chunk_cipher(&shared, &salt, &ephemeral, &recipient);
        wipe(&mut shared);
        if !bool::from(check.ct_eq(&kept_check)) {
            return Err(ArchiveError::WrongKey);
        }
        let mut reader = Self {
            inner,
            cipher,
            aad: header_digest(header_bytes),
            counter: 0,
            plain: Vec::new(),
            position: 0,
            finished: false,
            digest: header_prefix_digest(header_bytes),
            signer,
        };
        reader.next_chunk()?;
        Ok(reader)
    }

    /// Reads to the end, and confirms the signature follows the last chunk,
    /// verifies under the header's identity key, and ends the archive.
    pub fn finish(mut self) -> Result<(), ArchiveError> {
        let mut rest = Vec::new();
        self.read_to_end(&mut rest)
            .map_err(|error| ArchiveError::from_io(&error))?;
        let mut signature = [0u8; SIGNATURE_BYTES];
        read_exact(&mut self.inner, &mut signature)?;
        let mut extra = [0u8; 1];
        match self.inner.read(&mut extra) {
            Ok(0) => {}
            Ok(_) => return Err(ArchiveError::Corrupt),
            Err(error) => return Err(ArchiveError::from_io(&error)),
        }
        let digest: [u8; 32] = self.digest.finalize().into();
        self.signer
            .verify_strict(&signed_message(&digest), &Signature::from_bytes(&signature))
            .map_err(|_| ArchiveError::BadSignature)
    }

    fn next_chunk(&mut self) -> Result<(), ArchiveError> {
        let mut length = [0u8; 4];
        read_exact(&mut self.inner, &mut length)?;
        let length = u32::from_be_bytes(length) as usize;
        if !(TAG..=CHUNK + TAG).contains(&length) {
            return Err(ArchiveError::Corrupt);
        }
        let mut sealed = vec![0u8; length];
        read_exact(&mut self.inner, &mut sealed)?;
        self.digest.update((length as u32).to_be_bytes());
        self.digest.update(&sealed);
        let open = |last| {
            self.cipher.decrypt(
                &nonce(self.counter, last),
                Payload {
                    msg: &sealed,
                    aad: &self.aad,
                },
            )
        };
        let (plain, last) = match open(false) {
            Ok(plain) => (plain, false),
            Err(_) => (open(true).map_err(|_| ArchiveError::Corrupt)?, true),
        };
        self.counter += 1;
        self.plain = plain;
        self.position = 0;
        self.finished = last;
        Ok(())
    }
}

impl<R: Read> Read for ArchiveReader<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        while self.position == self.plain.len() {
            if self.finished {
                return Ok(0);
            }
            self.next_chunk().map_err(ArchiveError::into_io)?;
        }
        let taken = out.len().min(self.plain.len() - self.position);
        out[..taken].copy_from_slice(&self.plain[self.position..self.position + taken]);
        self.position += taken;
        Ok(taken)
    }
}

fn read_exact<R: Read + ?Sized>(inner: &mut R, out: &mut [u8]) -> Result<(), ArchiveError> {
    inner
        .read_exact(out)
        .map_err(|error| ArchiveError::from_io(&error))
}

fn decode_32(text: &str) -> Result<[u8; 32], ArchiveError> {
    BASE64
        .decode(text)
        .ok()
        .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
        .ok_or(ArchiveError::Corrupt)
}

/// The signature's running digest, once the magic, length and header are in.
fn header_prefix_digest(header_bytes: &[u8]) -> Sha256 {
    let mut digest = Sha256::new();
    digest.update(MAGIC);
    digest.update((header_bytes.len() as u32).to_be_bytes());
    digest.update(header_bytes);
    digest
}

fn header_digest(header_bytes: &[u8]) -> [u8; 32] {
    let mut digest = Sha256::new();
    digest.update(MAGIC);
    digest.update(header_bytes);
    digest.finalize().into()
}

fn chunk_cipher(
    shared: &[u8; 32],
    salt: &[u8; 32],
    ephemeral: &[u8; 32],
    recipient: &[u8; 32],
) -> ChaCha20Poly1305 {
    let mut key = expand(KEY_INFO, shared, salt, ephemeral, recipient);
    let cipher = ChaCha20Poly1305::new(&key.into());
    wipe(&mut key);
    cipher
}

fn expand(
    info_label: &[u8],
    shared: &[u8; 32],
    salt: &[u8; 32],
    ephemeral: &[u8; 32],
    recipient: &[u8; 32],
) -> [u8; 32] {
    let mut info = Vec::with_capacity(info_label.len() + 64);
    info.extend_from_slice(info_label);
    info.extend_from_slice(ephemeral);
    info.extend_from_slice(recipient);
    let mut out = [0u8; 32];
    Hkdf::<Sha256>::new(Some(salt), shared)
        .expand(&info, &mut out)
        .expect("one block of output");
    out
}

/// What the header records to tell a wrong key from a damaged header. It
/// comes from the shared secret by its own HKDF label, so it says nothing
/// about the chunk key.
fn key_check(
    shared: &[u8; 32],
    salt: &[u8; 32],
    ephemeral: &[u8; 32],
    recipient: &[u8; 32],
) -> [u8; 32] {
    expand(KEY_CHECK_INFO, shared, salt, ephemeral, recipient)
}

fn nonce(counter: u64, last: bool) -> Nonce {
    let mut bytes = [0u8; 12];
    bytes[3..11].copy_from_slice(&counter.to_be_bytes());
    bytes[11] = u8::from(last);
    bytes.into()
}

/// A [`Signer`] holding an Ed25519 identity secret, for tests and tools
/// that sign without Core.
pub fn signer(
    identity_secret: &[u8; 32],
) -> impl FnMut(&[u8; 32]) -> Result<[u8; SIGNATURE_BYTES], String> + use<> {
    let key = SigningKey::from_bytes(identity_secret);
    move |digest| Ok(key.sign(&signed_message(digest)).to_bytes())
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};

    use super::{
        ArchiveError, ArchiveReader, ArchiveRelease, ArchiveWriter, HeaderFields, read_header,
        signer,
    };
    use crate::keys::BackupPrivateKey;

    const IDENTITY: [u8; 32] = [9; 32];

    fn key(byte: u8, generation: u32) -> BackupPrivateKey {
        BackupPrivateKey::new([byte; 32], generation)
    }

    fn fields() -> HeaderFields {
        HeaderFields {
            release: ArchiveRelease {
                platform_version: "0.4.10".to_string(),
                services: Vec::new(),
            },
            created_at: 1_700_000_000,
            controller_id: "ctrl-1".to_string(),
            identity_key: ed25519_dalek::SigningKey::from_bytes(&IDENTITY)
                .verifying_key()
                .to_bytes(),
            recovery_wrap: None,
        }
    }

    fn seal_signed_by(plain: &[u8], key: &BackupPrivateKey, identity: [u8; 32]) -> Vec<u8> {
        let mut writer =
            ArchiveWriter::start(Vec::new(), fields(), &key.public_key(), u64::MAX).unwrap();
        writer.write_all(plain).unwrap();
        writer.finish(&mut signer(&identity)).unwrap().0
    }

    fn seal(plain: &[u8], key: &BackupPrivateKey) -> Vec<u8> {
        seal_signed_by(plain, key, IDENTITY)
    }

    fn open(archive: &[u8], key: &BackupPrivateKey) -> Result<Vec<u8>, ArchiveError> {
        let mut input = archive;
        let (header, bytes) = read_header(&mut input)?;
        let mut reader = ArchiveReader::open(input, &header, &bytes, key)?;
        let mut plain = Vec::new();
        reader
            .read_to_end(&mut plain)
            .map_err(|error| ArchiveError::from_io(&error))?;
        reader.finish()?;
        Ok(plain)
    }

    #[test]
    fn a_backup_opens_with_its_private_key_and_lists_without_one() {
        let owner = key(7, 3);
        let plain: Vec<u8> = (0..200_000u32).map(|n| n as u8).collect();
        let archive = seal(&plain, &owner);

        let (header, _) = read_header(&mut archive.as_slice()).unwrap();
        assert_eq!(header.key_generation, 3);
        assert_eq!(header.controller_id, "ctrl-1");
        assert_eq!(header.release.platform_version, "0.4.10");
        assert_eq!(header.created_at, 1_700_000_000);
        assert_eq!(open(&archive, &owner).unwrap(), plain);
        assert!(
            !archive
                .windows(16)
                .any(|window| window == &plain[1000..1016]),
            "no plaintext in the archive"
        );
    }

    #[test]
    fn an_empty_payload_round_trips() {
        let owner = key(7, 1);
        assert_eq!(open(&seal(b"", &owner), &owner).unwrap(), b"");
    }

    #[test]
    fn another_key_or_generation_does_not_open_it() {
        let archive = seal(b"home", &key(7, 3));
        assert_eq!(open(&archive, &key(8, 3)), Err(ArchiveError::WrongKey));
        assert_eq!(open(&archive, &key(7, 2)), Err(ArchiveError::WrongKey));
    }

    #[test]
    fn a_damaged_truncated_or_extended_archive_fails() {
        let owner = key(7, 1);
        let plain = vec![5u8; 150_000];
        let archive = seal(&plain, &owner);

        // The last chunk's tag, just before the signature.
        let mut flipped = archive.clone();
        let last = flipped.len() - super::SIGNATURE_BYTES - 1;
        flipped[last] ^= 1;
        assert_eq!(open(&flipped, &owner), Err(ArchiveError::Corrupt));

        let cut = &archive[..archive.len() - 70_000];
        assert_eq!(open(cut, &owner), Err(ArchiveError::Truncated));
        let unsigned = &archive[..archive.len() - super::SIGNATURE_BYTES];
        assert_eq!(open(unsigned, &owner), Err(ArchiveError::Truncated));

        let mut extended = archive.clone();
        extended.push(0);
        assert_eq!(open(&extended, &owner), Err(ArchiveError::Corrupt));
    }

    #[test]
    fn a_tampered_header_is_damaged_not_a_wrong_key() {
        let owner = key(7, 1);
        let archive = seal(b"home", &owner);
        let tamper = |from: &[u8], to: &[u8]| {
            let at = archive.windows(from.len()).position(|w| w == from).unwrap();
            let mut tampered = archive.clone();
            tampered[at..at + from.len()].copy_from_slice(to);
            tampered
        };

        let renamed = tamper(b"ctrl-1", b"ctrl-2");
        assert_eq!(open(&renamed, &owner), Err(ArchiveError::Corrupt));
        let redated = tamper(b"1700000000", b"1700000001");
        assert_eq!(open(&redated, &owner), Err(ArchiveError::Corrupt));
        let rereleased = tamper(b"0.4.10", b"0.4.11");
        assert_eq!(open(&rereleased, &owner), Err(ArchiveError::Corrupt));
        assert_eq!(open(&renamed, &key(8, 1)), Err(ArchiveError::WrongKey));
    }

    /// S5: an archive signed by any key but the one its header names is
    /// refused, however well it decrypts.
    #[test]
    fn an_archive_signed_by_another_key_is_refused() {
        let owner = key(7, 1);
        let forged = seal_signed_by(b"home", &owner, [10; 32]);
        assert_eq!(open(&forged, &owner), Err(ArchiveError::BadSignature));

        let mut flipped = seal(b"home", &owner);
        let last = flipped.len() - 1;
        flipped[last] ^= 1;
        assert_eq!(open(&flipped, &owner), Err(ArchiveError::BadSignature));
    }

    #[test]
    fn writing_past_the_cap_fails() {
        let owner = key(7, 1);
        let mut writer =
            ArchiveWriter::start(Vec::new(), fields(), &owner.public_key(), 100_000).unwrap();
        let error = writer.write_all(&vec![0u8; 200_000]).unwrap_err();
        assert_eq!(
            ArchiveError::from_io(&error),
            ArchiveError::TooLarge(100_000)
        );
    }

    #[test]
    fn something_else_is_not_an_archive() {
        assert_eq!(
            read_header(&mut b"PK\x03\x04 not a backup".as_slice()).unwrap_err(),
            ArchiveError::NotAnArchive
        );
    }
}

/// The clear-header vectors `packages/controller` reads too (S11), so the
/// two readers cannot drift apart.
#[cfg(test)]
mod header_vectors {
    use super::*;

    fn vectors() -> serde_json::Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/protocol/testdata/home-backup/header-vectors.json"
        );
        let text = std::fs::read_to_string(path).expect("header vectors are checked in");
        serde_json::from_str(&text).expect("header vectors are JSON")
    }

    fn file(vector: &serde_json::Value) -> Vec<u8> {
        BASE64
            .decode(vector["file"].as_str().expect("file"))
            .expect("file is base64")
    }

    #[test]
    fn every_valid_header_reads_as_its_fields() {
        for vector in vectors()["valid"].as_array().expect("valid") {
            let name = &vector["name"];
            let (header, _) = header_in(&file(vector))
                .unwrap_or_else(|e| panic!("{name}: {e}"))
                .unwrap_or_else(|| panic!("{name}: incomplete"));
            let expected = &vector["header"];
            assert_eq!(header.controller_id, expected["controllerId"], "{name}");
            assert_eq!(header.key_generation, expected["keyGeneration"], "{name}");
            assert_eq!(header.public_key, expected["publicKey"], "{name}");
            assert_eq!(
                header.release.platform_version, expected["platformVersion"],
                "{name}"
            );
            assert_eq!(header.created_at, expected["createdAt"], "{name}");
        }
    }

    #[test]
    fn no_invalid_header_reads_as_a_backup() {
        for vector in vectors()["invalid"].as_array().expect("invalid") {
            let name = &vector["name"];
            assert!(
                !matches!(header_in(&file(vector)), Ok(Some(_))),
                "{name} read as a backup"
            );
        }
    }
}
