use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

use crate::{Followed, LogSource, Origin, Service};

pub struct HostSource {
    controller_dir: PathBuf,
}

impl HostSource {
    pub fn new(controller_dir: impl Into<PathBuf>) -> Self {
        Self {
            controller_dir: controller_dir.into(),
        }
    }

    fn command(&self, service: Service, since: Option<u64>, lines: usize, follow: bool) -> Command {
        let lines = lines.to_string();
        match service.origin() {
            Origin::Compose(name) => {
                let mut command = Command::new("docker");
                command
                    .args(["compose", "logs", "--no-color", "--no-log-prefix", "--tail"])
                    .arg(lines)
                    .current_dir(&self.controller_dir);
                if let Some(since) = since {
                    command.arg("--since").arg(since.to_string());
                }
                if follow {
                    command.arg("--follow");
                }
                command.arg(name);
                command
            }
            Origin::Journald(unit) => {
                let mut command = Command::new("journalctl");
                command
                    .args([
                        "--quiet",
                        "--unit",
                        unit,
                        "--output",
                        "short-iso",
                        "--no-pager",
                        "--lines",
                    ])
                    .arg(lines);
                if let Some(since) = since {
                    command.arg("--since").arg(format!("@{since}"));
                }
                if follow {
                    command.arg("--follow");
                }
                command
            }
        }
    }
}

impl LogSource for HostSource {
    fn recent(
        &self,
        service: Service,
        since: Option<u64>,
        limit: usize,
    ) -> Result<Vec<String>, String> {
        let output = self
            .command(service, since, limit, false)
            .stdin(Stdio::null())
            .output()
            .map_err(|error| format!("could not read the log: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "could not read the log: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::to_string)
            .collect())
    }

    fn follow(&self, service: Service) -> Result<Followed, String> {
        let mut child = self
            .command(service, None, 0, true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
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
        Ok(Followed {
            lines: Box::new(lines),
            stop: Box::new(move || stop(&child)),
        })
    }
}

fn stop(child: &Mutex<Child>) {
    if let Ok(mut child) = child.lock() {
        let _ = child.kill();
        let _ = child.wait();
    }
}
