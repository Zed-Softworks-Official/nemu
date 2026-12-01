use std::io::{BufRead, BufReader};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::{Followed, LogSource, Origin, Recent, Service};

const JOURNAL_CURSOR: &str = "-- cursor: ";
/// How long Docker or journald may take to read a snapshot. Core waits a
/// little longer for the reply.
pub const READ_TIMEOUT: Duration = Duration::from_secs(10);

pub struct HostSource {
    controller_dir: PathBuf,
    read_timeout: Duration,
}

/// Where a snapshot of a host log ended: the arguments that follow the log
/// from there.
pub struct HostCursor {
    resume: Vec<String>,
    /// Docker's `--since` includes lines stamped exactly at it, so the first
    /// `count` lines with that `stamp` were already in the snapshot.
    seen: Seen,
}

#[derive(Default)]
struct Seen {
    stamp: String,
    count: usize,
}

impl HostSource {
    pub fn new(controller_dir: impl Into<PathBuf>) -> Self {
        Self {
            controller_dir: controller_dir.into(),
            read_timeout: READ_TIMEOUT,
        }
    }

    pub fn with_read_timeout(self, read_timeout: Duration) -> Self {
        Self {
            read_timeout,
            ..self
        }
    }

    fn compose(&self, name: &str) -> Command {
        let mut command = Command::new("docker");
        command
            .args([
                "compose",
                "logs",
                "--no-color",
                "--no-log-prefix",
                "--timestamps",
            ])
            .current_dir(&self.controller_dir);
        command.arg(name);
        command
    }

    fn journal(unit: &str) -> Command {
        let mut command = Command::new("journalctl");
        command.args([
            "--quiet",
            "--unit",
            unit,
            "--output",
            "short-iso",
            "--no-pager",
        ]);
        command
    }

    fn recent_command(&self, service: Service, since: Option<u64>, limit: usize) -> Command {
        let limit = limit.to_string();
        match service.origin() {
            Origin::Compose(name) => {
                let mut command = self.compose(name);
                command.arg("--tail").arg(limit);
                if let Some(since) = since {
                    command.arg("--since").arg(since.to_string());
                }
                command
            }
            Origin::Journald(unit) => {
                let mut command = Self::journal(unit);
                command.args(["--show-cursor", "--lines"]).arg(limit);
                if let Some(since) = since {
                    command.arg("--since").arg(format!("@{since}"));
                }
                command
            }
        }
    }

    fn follow_command(&self, service: Service, after: &HostCursor) -> Command {
        let mut command = match service.origin() {
            Origin::Compose(name) => self.compose(name),
            Origin::Journald(unit) => Self::journal(unit),
        };
        command.args(&after.resume).arg("--follow");
        command
    }
}

fn unix(moment: Duration) -> String {
    format!("{}.{:09}", moment.as_secs(), moment.subsec_nanos())
}

/// Splits Docker's `--timestamps` stamp from the line it prefixes.
fn unstamp(line: &str) -> (&str, &str) {
    line.split_once(' ').unwrap_or((line, ""))
}

impl LogSource for HostSource {
    type Cursor = HostCursor;

    fn recent(
        &self,
        service: Service,
        since: Option<u64>,
        limit: usize,
    ) -> Result<Recent<HostCursor>, String> {
        let moment = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let output = bounded(
            self.recent_command(service, since, limit),
            self.read_timeout,
        )?;
        if !output.status.success() {
            return Err(format!(
                "could not read the log: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let mut lines: Vec<&str> = text.lines().collect();
        let since_moment = |flag: String| HostCursor {
            resume: vec!["--since".into(), flag],
            seen: Seen::default(),
        };
        Ok(match service.origin() {
            Origin::Compose(_) => {
                let (stamps, lines): (Vec<&str>, Vec<String>) = lines
                    .iter()
                    .map(|line| {
                        let (stamp, text) = unstamp(line);
                        (stamp, text.to_string())
                    })
                    .unzip();
                let end = match stamps.last() {
                    Some(&at) => HostCursor {
                        resume: vec!["--since".into(), at.into()],
                        seen: Seen {
                            stamp: at.into(),
                            count: stamps.iter().filter(|&&stamp| stamp == at).count(),
                        },
                    },
                    None => since_moment(unix(moment)),
                };
                Recent { lines, end }
            }
            Origin::Journald(_) => {
                let cursor = lines
                    .last()
                    .copied()
                    .and_then(|last| last.strip_prefix(JOURNAL_CURSOR));
                let end = match cursor {
                    Some(cursor) => {
                        lines.pop();
                        HostCursor {
                            resume: vec![format!("--after-cursor={cursor}")],
                            seen: Seen::default(),
                        }
                    }
                    None => since_moment(format!("@{}", unix(moment))),
                };
                Recent {
                    lines: lines.into_iter().map(str::to_string).collect(),
                    end,
                }
            }
        })
    }

    fn follow(&self, service: Service, after: HostCursor) -> Result<Followed, String> {
        let mut child = self
            .follow_command(service, &after)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .map_err(|error| format!("could not follow the log: {error}"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "could not follow the log".to_string())?;
        let child = Arc::new(Mutex::new(child));
        let lines = BufReader::new(stdout)
            .split(b'\n')
            .map_while(Result::ok)
            .map(|line| String::from_utf8_lossy(&line).into_owned());
        let lines: Box<dyn Iterator<Item = String> + Send> = match service.origin() {
            Origin::Compose(_) => {
                let Seen { stamp, mut count } = after.seen;
                Box::new(lines.filter_map(move |line| {
                    let (at, text) = unstamp(&line);
                    if count > 0 && at == stamp {
                        count -= 1;
                        return None;
                    }
                    Some(text.to_string())
                }))
            }
            Origin::Journald(_) => Box::new(lines),
        };
        Ok(Followed {
            lines,
            stop: Box::new(move || stop(&child)),
        })
    }
}

/// Runs `command` in its own process group, and kills the group if it takes
/// longer than `timeout`.
fn bounded(mut command: Command, timeout: Duration) -> Result<Output, String> {
    let child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
        .map_err(|error| format!("could not read the log: {error}"))?;
    let group = child.id();
    let (finished, output) = channel();
    std::thread::spawn(move || finished.send(child.wait_with_output()));
    let output = match output.recv_timeout(timeout) {
        Ok(output) => output,
        Err(_) => {
            kill_group(group);
            return Err(format!("could not read the log within {timeout:?}"));
        }
    };
    output.map_err(|error| format!("could not read the log: {error}"))
}

/// Docker runs `compose` as a child of its CLI, so the whole group goes.
fn kill_group(group: u32) {
    let Ok(group) = libc::pid_t::try_from(group) else {
        return;
    };
    // SAFETY: `killpg` takes plain integers and touches no memory.
    unsafe { libc::killpg(group, libc::SIGKILL) };
}

fn stop(child: &Mutex<Child>) {
    if let Ok(mut child) = child.lock() {
        kill_group(child.id());
        let _ = child.wait();
    }
}
