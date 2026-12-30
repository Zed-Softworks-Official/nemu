use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;

use crate::install::UpdaterArch;
use crate::manifest::ReleaseManifest;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostBinary {
    LogReader,
    Archiver,
    Restarter,
}

impl HostBinary {
    pub const ALL: [Self; 3] = [Self::LogReader, Self::Archiver, Self::Restarter];

    pub fn stack_path(self, arch: UpdaterArch) -> &'static str {
        match (self, arch) {
            (Self::LogReader, UpdaterArch::Amd64) => "log-reader/amd64.base64",
            (Self::LogReader, UpdaterArch::Arm64) => "log-reader/arm64.base64",
            (Self::Archiver, UpdaterArch::Amd64) => "archiver/amd64.base64",
            (Self::Archiver, UpdaterArch::Arm64) => "archiver/arm64.base64",
            (Self::Restarter, UpdaterArch::Amd64) => "restarter/amd64.base64",
            (Self::Restarter, UpdaterArch::Arm64) => "restarter/arm64.base64",
        }
    }

    pub const fn path(self) -> &'static str {
        match self {
            Self::LogReader => "log-reader/nemu-logs",
            Self::Archiver => "archiver/nemu-archiver",
            Self::Restarter => "restarter/nemu-restarter",
        }
    }

    pub(crate) fn previous(self) -> &'static str {
        match self {
            Self::LogReader => "previous-log-reader",
            Self::Archiver => "previous-archiver",
            Self::Restarter => "previous-restarter",
        }
    }

    pub(crate) fn unit_name(self) -> &'static str {
        match self {
            Self::LogReader => "nemu-logs.service",
            Self::Archiver => "nemu-archiver.service",
            Self::Restarter => "nemu-restarter.service",
        }
    }

    pub(crate) fn description(self) -> &'static str {
        match self {
            Self::LogReader => "Nemu Log reader",
            Self::Archiver => "Nemu Archiver",
            Self::Restarter => "Nemu Restarter",
        }
    }

    pub(crate) fn display_name(self) -> &'static str {
        match self {
            Self::LogReader => "Log reader",
            Self::Archiver => "Archiver",
            Self::Restarter => "Restarter",
        }
    }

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

    pub(crate) fn place(self, controller_dir: &Path, bytes: &[u8]) -> std::io::Result<bool> {
        use std::os::unix::fs::PermissionsExt;

        let path = controller_dir.join(self.path());
        if std::fs::read(&path).is_ok_and(|current| current == bytes) {
            return Ok(false);
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let staged = path.with_extension("next");
        std::fs::write(&staged, bytes)?;
        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))?;
        std::fs::rename(&staged, &path)?;
        Ok(true)
    }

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
