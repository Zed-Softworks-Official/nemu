use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::command::run_within;

const ANSWER_WITHIN: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SystemSlot {
    A,
    B,
}

impl SystemSlot {
    pub fn other(self) -> Self {
        match self {
            Self::A => Self::B,
            Self::B => Self::A,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunningSlot {
    pub slot: SystemSlot,
    pub trial: bool,
}

pub trait SystemSlots {
    fn running(&self) -> Result<RunningSlot, String>;
    fn write_spare(&self, bundle: &Path, slot_hash: &str) -> Result<(), String>;
    fn restart_into_spare(&self) -> Result<(), String>;
    fn confirm(&self) -> Result<(), String>;
    fn restart(&self) -> Result<(), String>;
}

pub struct RugixSlots {
    program: PathBuf,
    systemctl: PathBuf,
}

impl RugixSlots {
    pub(crate) fn new() -> Self {
        Self {
            program: PathBuf::from("rugix-ctrl"),
            systemctl: PathBuf::from("systemctl"),
        }
    }

    fn ask(&self, args: &[&str]) -> Result<String, String> {
        let mut command = Command::new(&self.program);
        command.args(args);
        run_within(command, ANSWER_WITHIN)
    }

    fn run(&self, command: &mut Command) -> Result<Vec<u8>, String> {
        let output = command
            .output()
            .map_err(|error| format!("could not run {}: {error}", self.program.display()))?;
        if output.status.success() {
            Ok(output.stdout)
        } else {
            Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
        }
    }
}

#[derive(Deserialize)]
struct SystemInfo {
    boot: BootInfo,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BootInfo {
    active_group: SystemSlot,
    default_group: SystemSlot,
}

impl SystemSlots for RugixSlots {
    fn running(&self) -> Result<RunningSlot, String> {
        let failed = |error: String| format!("could not read which System slot runs: {error}");
        let info = self.ask(&["system", "info", "--json"]).map_err(failed)?;
        let SystemInfo { boot } =
            serde_json::from_str(&info).map_err(|error| failed(error.to_string()))?;
        Ok(RunningSlot {
            slot: boot.active_group,
            trial: boot.active_group != boot.default_group,
        })
    }

    fn write_spare(&self, bundle: &Path, slot_hash: &str) -> Result<(), String> {
        self.run(
            Command::new(&self.program)
                .args(["update", "install"])
                .arg(bundle)
                .args(["--bundle-hash", slot_hash, "--reboot", "no"]),
        )
        .map(|_| ())
        .map_err(|error| format!("could not write the spare System slot: {error}"))
    }

    fn restart_into_spare(&self) -> Result<(), String> {
        self.ask(&["system", "reboot", "--spare"])
            .map(|_| ())
            .map_err(|error| format!("could not restart into the spare System slot: {error}"))
    }

    fn confirm(&self) -> Result<(), String> {
        self.ask(&["system", "commit"])
            .map(|_| ())
            .map_err(|error| format!("could not confirm the System slot: {error}"))
    }

    fn restart(&self) -> Result<(), String> {
        let mut command = Command::new(&self.systemctl);
        command.arg("reboot");
        run_within(command, ANSWER_WITHIN)
            .map(|_| ())
            .map_err(|error| format!("could not restart the Controller: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use std::fs::{self, Permissions};
    use std::os::unix::fs::PermissionsExt;

    use super::*;
    use crate::test_support::TempHome;

    fn engine(home: &TempHome, script: &str) -> RugixSlots {
        let program = home.path().join("rugix-ctrl");
        fs::write(&program, format!("#!/bin/sh\n{script}\n")).unwrap();
        fs::set_permissions(&program, Permissions::from_mode(0o755)).unwrap();
        RugixSlots {
            systemctl: program.clone(),
            program,
        }
    }

    fn running(active: &str, default: &str) -> Result<RunningSlot, String> {
        let home = TempHome::new();
        engine(
            &home,
            &format!(
                r#"[ "$*" = "system info --json" ] || exit 1
echo '{{"slots":{{}},"boot":{{"bootFlow":"rpi-tryboot","activeGroup":{active},"defaultGroup":{default},"groups":{{"a":{{}},"b":{{}}}}}},"state":{{"status":"Active"}}}}'"#
            ),
        )
        .running()
    }

    #[test]
    fn a_slot_that_is_not_the_default_runs_on_trial() {
        let slot = SystemSlot::B;

        assert_eq!(
            running(r#""b""#, r#""b""#),
            Ok(RunningSlot { slot, trial: false })
        );
        assert_eq!(
            running(r#""b""#, r#""a""#),
            Ok(RunningSlot { slot, trial: true })
        );
    }

    #[test]
    fn an_engine_that_does_not_say_which_slot_runs_is_a_failure() {
        for (active, default) in [("null", r#""a""#), (r#""a""#, "null"), (r#""c""#, r#""a""#)] {
            let error = running(active, default).unwrap_err();
            assert!(
                error.starts_with("could not read which System slot runs: "),
                "{error}"
            );
        }
        let missing = RugixSlots {
            program: "/nonexistent/rugix-ctrl".into(),
            systemctl: "/nonexistent/systemctl".into(),
        };
        assert!(missing.running().is_err());
    }

    #[test]
    fn the_bundle_goes_to_the_spare_slot_with_its_hash_and_without_a_restart() {
        let home = TempHome::new();
        let called = home.path().join("called");
        let slots = engine(
            &home,
            &format!(r#"printf '%s\n' "$@" >'{}'"#, called.display()),
        );

        slots
            .write_spare(Path::new("/data/a bundle"), "sha512-256:ab")
            .unwrap();

        assert_eq!(
            fs::read_to_string(called).unwrap(),
            "update\ninstall\n/data/a bundle\n--bundle-hash\nsha512-256:ab\n--reboot\nno\n"
        );
    }

    type Ask = fn(&RugixSlots) -> Result<(), String>;

    const ASKS: [(Ask, &str, &str); 3] = [
        (
            RugixSlots::restart_into_spare,
            "system reboot --spare",
            "could not restart into the spare System slot",
        ),
        (
            RugixSlots::confirm,
            "system commit",
            "could not confirm the System slot",
        ),
        (
            RugixSlots::restart,
            "reboot",
            "could not restart the Controller",
        ),
    ];

    #[test]
    fn each_request_runs_its_command() {
        for (ask, command, _) in ASKS {
            let home = TempHome::new();
            let slots = engine(&home, &format!(r#"[ "$*" = "{command}" ]"#));

            assert_eq!(ask(&slots), Ok(()), "{command}");
        }
    }

    #[test]
    fn a_request_that_fails_says_why() {
        for (ask, _, failure) in ASKS {
            let home = TempHome::new();
            let slots = engine(&home, "echo 'the drive is full' >&2; exit 1");

            let error = ask(&slots).unwrap_err();

            assert!(error.starts_with(failure), "{error}");
            assert!(error.ends_with("the drive is full"), "{error}");
        }
    }

    #[test]
    fn a_refused_bundle_says_why() {
        let home = TempHome::new();
        let slots = engine(&home, "echo 'the hash does not match' >&2; exit 1");

        assert_eq!(
            slots.write_spare(Path::new("/data/bundle"), "sha512-256:ab"),
            Err("could not write the spare System slot: the hash does not match".to_string())
        );
    }
}
