//! The Home backup archive format (ADR-0049) and the Backup key halves
//! (ADR-0050). The Archiver writes and restores archives with it; Core reads
//! their clear headers with it to pick a restore's key. One definition, so
//! the two never disagree about what an archive is.

pub mod archive;
pub mod keys;

pub use archive::{
    ArchiveError, ArchiveHeader, ArchiveReader, ArchiveRelease, ArchiveWriter, HeaderFields,
    ServiceImage, Signer, header_in, read_header, signed_message, signer,
};
pub use keys::{BackupPrivateKey, BackupPublicKey};
