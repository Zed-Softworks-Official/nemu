use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::command::run_within;

const ANSWER_WITHIN: Duration = Duration::from_secs(60);
const LONGEST_ERROR_CHARS: usize = 300;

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
    fn write_spare(
        &self,
        bundle: &Path,
        slot_hash: &str,
        percent_done: &mut dyn FnMut(u64),
    ) -> Result<(), String>;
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
        run_within(command, ANSWER_WITHIN).map_err(|error| readable(&error))
    }

    fn install(
        &self,
        bundle: &Path,
        slot_hash: &str,
        percent_done: &mut dyn FnMut(u64),
    ) -> Result<(), String> {
        let failed =
            |error: io::Error| format!("could not run {}: {error}", self.program.display());
        let mut engine = Command::new(&self.program)
            .args(["update", "install"])
            .arg(bundle)
            .args(["--bundle-hash", slot_hash, "--reboot", "no"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(failed)?;
        let errors = engine.stderr.take().map(|mut stderr| {
            std::thread::spawn(move || {
                let mut errors = Vec::new();
                let _ = stderr.read_to_end(&mut errors);
                errors
            })
        });
        for line in engine.stdout.take().into_iter().flat_map(lines) {
            if let Ok(EngineEvent::UpdateProgress { progress }) = serde_json::from_slice(&line) {
                percent_done(progress as u64);
            }
        }
        let status = engine.wait().map_err(failed)?;
        if status.success() {
            return Ok(());
        }
        let errors = errors.and_then(|errors| errors.join().ok());
        let error = readable(&String::from_utf8_lossy(&errors.unwrap_or_default()));
        Err(if error.is_empty() {
            status.to_string()
        } else {
            error
        })
    }
}

fn lines(output: impl Read) -> impl Iterator<Item = Vec<u8>> {
    BufReader::new(output).split(b'\n').map_while(Result::ok)
}

#[derive(Deserialize)]
#[serde(tag = "event")]
enum EngineEvent {
    UpdateProgress {
        progress: f64,
    },
    #[serde(other)]
    Other,
}

fn readable(errors: &str) -> String {
    errors
        .split(['\n', '\r'])
        .map(|line| {
            let line = without_terminal_codes(line);
            let line = line.trim_start_matches(|c: char| c.is_whitespace() || "├│╰─╴▶".contains(c));
            let line = line.strip_prefix("cause: ").unwrap_or(line);
            line.trim_end().to_string()
        })
        .rfind(|line| !line.is_empty() && !line.starts_with("at crates/"))
        .unwrap_or_default()
        .chars()
        .take(LONGEST_ERROR_CHARS)
        .collect()
}

fn without_terminal_codes(line: &str) -> String {
    let mut plain = String::new();
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.next() == Some('[') {
                let _ = chars.find(|c| ('@'..='~').contains(c));
            }
        } else if !c.is_control() {
            plain.push(c);
        }
    }
    plain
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

    fn write_spare(
        &self,
        bundle: &Path,
        slot_hash: &str,
        percent_done: &mut dyn FnMut(u64),
    ) -> Result<(), String> {
        self.install(bundle, slot_hash, percent_done)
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
            .write_spare(Path::new("/data/a bundle"), "sha512-256:ab", &mut |_| {})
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

    const WRITING: &str = concat!(
        r#"{"event":"CompatibilityCheckSkipped","scope":"system","reason":"bundle component metadata is absent and not required by policy"}"#,
        "\n",
        r#"{"event":"UpdateProgress","progress":0.40047160102587237}"#,
        "\n",
        r#"{"event":"UpdateProgress","progress":9.735346114252254}"#,
        "\n",
        r#"{"event":"UpdateProgress","progress":99.77582839540537}"#,
        "\n",
        r#"{"event":"UpdateProgress","progress":100.0}"#,
        "\n",
    );
    const LOG: &str = concat!(
        "\r\u{1b}[2K INFO installing update to boot group \"b\"\n",
        "\r\u{1b}[2K\r\u{1b}[2K WARN skipping component compatibility check scope=\"system\" reason=\"bundle component metadata is absent and not required by policy\"\n",
        "\r\u{1b}[2K\r\u{1b}[2K INFO running hooks for \"update-install/pre-update\"\n",
        "\r\u{1b}[2K\r\u{1b}[2K INFO installing bundle payload 0 to slot boot-b\n",
    );
    const INVALID_BLOCK: &str = concat!(
        "\r\u{1b}[2K\r\u{1b}[2K WARN downloaded block rejected, fetching replacement block=788 error=invalid block hash\n",
        "╰╴at crates/libs/rugix-bundle/src/reader/block_fetcher.rs:376:9\n",
        "\r\u{1b}[2Kunable to decode payload\n",
        "├╴at crates/apps/rugix-ctrl/src/operations/install/system.rs:334:42\n",
        "│   \n",
        "╰─▶ cause: invalid block hash\n",
        "    ╰╴at crates/libs/rugix-bundle/src/reader/block_fetcher.rs:376:9\n",
    );

    fn write(stdout: &str, stderr: &str, status: &str) -> (Result<(), String>, Vec<u64>) {
        let home = TempHome::new();
        let printed = |name: &str, text: &str| {
            let path = home.path().join(name);
            fs::write(&path, text).unwrap();
            path.display().to_string()
        };
        let (stdout, stderr) = (printed("stdout", stdout), printed("stderr", stderr));
        let slots = engine(
            &home,
            &format!("cat '{stderr}' >&2; cat '{stdout}'; {status}"),
        );
        let mut seen = Vec::new();
        let written = slots.write_spare(Path::new("/data/bundle"), "sha512-256:ab", &mut |done| {
            seen.push(done)
        });
        (written, seen)
    }

    #[test]
    fn a_write_reports_how_far_it_is_in_percent() {
        assert_eq!(write(WRITING, LOG, "exit 0"), (Ok(()), vec![0, 9, 99, 100]));
    }

    #[test]
    fn a_write_that_fails_says_why_in_one_short_line() {
        let refused = [LOG, INVALID_BLOCK].concat();
        let long = "é".repeat(5_000);
        let much = [LOG, INVALID_BLOCK].concat().repeat(200);
        for (stderr, status, reason) in [
            (refused.as_str(), "exit 1", "invalid block hash"),
            (much.as_str(), "exit 1", "invalid block hash"),
            ("the drive is full\n", "exit 1", "the drive is full"),
            (long.as_str(), "exit 1", &long[..2 * LONGEST_ERROR_CHARS]),
            ("", "exit 3", "exit status: 3"),
            ("", "kill -9 $$", "signal: 9 (SIGKILL)"),
        ] {
            assert_eq!(
                write(WRITING, stderr, status).0,
                Err(format!("could not write the spare System slot: {reason}"))
            );
        }
    }
}
