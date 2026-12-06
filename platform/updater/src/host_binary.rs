//! Host daemons a Release carries beside the Updater: the Log reader
//! (ADR-0042) and the Archiver (ADR-0049). Each rides in the manifest as a
//! base64 stack file per architecture, runs as its own systemd unit, and has
//! no fallback wrapper: the next Release replaces a broken one.

use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;

use crate::install::UpdaterArch;
use crate::manifest::ReleaseManifest;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostBinary {
    LogReader,
    Archiver,
}

impl HostBinary {
    pub const ALL: [Self; 2] = [Self::LogReader, Self::Archiver];

    /// Where a Release carries the binary for `arch`, base64-encoded.
    ///
    /// It rides as a stack file, not a manifest field: every Updater since
    /// 0.1.0 skips a stack path it does not know, but rejects a field it does
    /// not know. No Updater writes it to the Controller directory.
    pub fn stack_path(self, arch: UpdaterArch) -> &'static str {
        match (self, arch) {
            (Self::LogReader, UpdaterArch::Amd64) => "log-reader/amd64.base64",
            (Self::LogReader, UpdaterArch::Arm64) => "log-reader/arm64.base64",
            (Self::Archiver, UpdaterArch::Amd64) => "archiver/amd64.base64",
            (Self::Archiver, UpdaterArch::Arm64) => "archiver/arm64.base64",
        }
    }

    /// The binary its unit runs, under the Controller directory.
    pub const fn path(self) -> &'static str {
        match self {
            Self::LogReader => "log-reader/nemu-logs",
            Self::Archiver => "archiver/nemu-archiver",
        }
    }

    /// Its copy in the Rollback snapshot.
    pub(crate) fn previous(self) -> &'static str {
        match self {
            Self::LogReader => "previous-log-reader",
            Self::Archiver => "previous-archiver",
        }
    }

    pub(crate) fn unit_name(self) -> &'static str {
        match self {
            Self::LogReader => "nemu-logs.service",
            Self::Archiver => "nemu-archiver.service",
        }
    }

    pub(crate) fn description(self) -> &'static str {
        match self {
            Self::LogReader => "Nemu Log reader",
            Self::Archiver => "Nemu Archiver",
        }
    }

    pub(crate) fn display_name(self) -> &'static str {
        match self {
            Self::LogReader => "Log reader",
            Self::Archiver => "Archiver",
        }
    }

    /// The binary the Release carries for `arch`. `None` for a Release
    /// published before this daemon existed.
    pub(crate) fn decode(
        self,
        manifest: &ReleaseManifest,
        arch: UpdaterArch,
    ) -> Result<Option<Vec<u8>>, base64::DecodeError> {
        let path = self.stack_path(arch);
        let Some(file) = manifest.stack_files.iter().find(|file| file.path == path) else {
            return Ok(None);
        };
        BASE64.decode(file.contents.trim()).map(Some)
    }

    /// Writes the binary in place of the running one. `false` when it already
    /// has these bytes, so the service need not restart.
    pub(crate) fn place(self, controller_dir: &Path, bytes: &[u8]) -> std::io::Result<bool> {
        use std::os::unix::fs::PermissionsExt;

        let path = controller_dir.join(self.path());
        if std::fs::read(&path).is_ok_and(|current| current == bytes) {
            return Ok(false);
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // Renamed over the running binary, which a write in place would fail on.
        let staged = path.with_extension("next");
        std::fs::write(&staged, bytes)?;
        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))?;
        std::fs::rename(&staged, &path)?;
        Ok(true)
    }

    /// Writes its systemd unit to `unit` as the installer does. `false` when
    /// it already says this.
    pub(crate) fn install_unit(self, unit: &Path, controller_dir: &Path) -> std::io::Result<bool> {
        let text = format!(
            "[Unit]
Description={description}
Documentation=https://github.com/Zed-Softworks-Official/nemu/blob/master/docs/deployment/install.md
After=docker.service

[Service]
Type=simple
Environment=NEMU_DIR={dir}
ExecStart={binary}
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
",
            description = self.description(),
            dir = controller_dir.display(),
            binary = controller_dir.join(self.path()).display(),
        );
        if std::fs::read_to_string(unit).is_ok_and(|current| current == text) {
            return Ok(false);
        }
        if let Some(parent) = unit.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(unit, text)?;
        Ok(true)
    }
}
