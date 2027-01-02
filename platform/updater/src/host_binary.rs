use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;

use crate::files;
use crate::install::UpdaterArch;
use crate::manifest::ReleaseManifest;

const SHARED_SANDBOX: &str = "\
Environment=DOCKER_CONFIG=/tmp/docker
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=disconnected
PrivateDevices=yes
PrivateIPC=yes
PrivateUsers=identity
ProtectProc=invisible
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=strict
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
SystemCallArchitectures=native
SystemCallErrorNumber=EPERM
SystemCallFilter=@system-service
SystemCallFilter=~@privileged @resources
SystemCallFilter=@chown";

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

    fn own_sandbox(self) -> &'static str {
        match self {
            Self::LogReader => {
                "\
ReadWritePaths={dir}/run
CapabilityBoundingSet=CAP_CHOWN
RestrictAddressFamilies=AF_UNIX
PrivateNetwork=yes
IPAddressDeny=any"
            }
            Self::Archiver => {
                "\
ReadWritePaths={dir}
CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
ProcSubset=pid
SystemCallFilter=setpriority ioprio_set"
            }
            Self::Restarter => {
                "\
ReadWritePaths={dir}/run {dir}/restarter {dir}/updater
CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE
RestrictAddressFamilies=AF_UNIX AF_INET
IPAddressDeny=any
IPAddressAllow=localhost
ProcSubset=pid"
            }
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

    pub(crate) fn place(self, controller_dir: &Path, bytes: &[u8]) -> Result<bool, String> {
        let path = controller_dir.join(self.path());
        if std::fs::read(&path).is_ok_and(|current| current == bytes) {
            return Ok(false);
        }
        files::write_executable(&path, bytes)?;
        Ok(true)
    }

    fn unit(self, controller_dir: &Path) -> String {
        format!(
            "[Unit]
Description={description}
Documentation=https://github.com/Zed-Softworks-Official/nemu/blob/master/docs/deployment/install.md
After=docker.service

[Service]
Type=simple
Environment=NEMU_DIR={{dir}}
ExecStart={{dir}}/{binary}
Restart=always
RestartSec=5
{SHARED_SANDBOX}
{own_sandbox}

[Install]
WantedBy=multi-user.target
",
            description = self.description(),
            binary = self.path(),
            own_sandbox = self.own_sandbox(),
        )
        .replace("{dir}", &controller_dir.display().to_string())
    }

    pub(crate) fn unit_outdated(self, unit: &Path, controller_dir: &Path) -> bool {
        std::fs::read_to_string(unit).ok() != Some(self.unit(controller_dir))
    }

    pub(crate) fn install_unit(self, unit: &Path, controller_dir: &Path) -> Result<bool, String> {
        if !self.unit_outdated(unit, controller_dir) {
            return Ok(false);
        }
        files::write(unit, self.unit(controller_dir))?;
        Ok(true)
    }
}
