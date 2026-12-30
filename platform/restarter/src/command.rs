use std::io;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::mpsc::channel;
use std::time::Duration;

pub(crate) fn run_within(mut command: Command, within: Duration) -> Result<String, String> {
    let name = command.get_program().to_string_lossy().into_owned();
    let failed = |error: io::Error| format!("could not run {name}: {error}");
    let child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
        .map_err(failed)?;
    let group = child.id();
    let (finished, output) = channel();
    std::thread::spawn(move || finished.send(child.wait_with_output()));
    let Ok(output) = output.recv_timeout(within) else {
        kill_group(group);
        return Err(format!("{name} did not finish within {within:?}"));
    };
    let output = output.map_err(failed)?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(format!(
            "{name} failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

fn kill_group(group: u32) {
    let Ok(group) = libc::pid_t::try_from(group) else {
        return;
    };
    // SAFETY: `killpg` takes plain integers and touches no memory.
    unsafe { libc::killpg(group, libc::SIGKILL) };
}

#[cfg(test)]
mod tests {
    use std::process::Command;
    use std::time::{Duration, Instant};

    use super::run_within;

    fn shell(script: &str) -> Command {
        let mut command = Command::new("sh");
        command.args(["-c", script]);
        command
    }

    #[test]
    fn returns_what_the_command_printed_or_why_it_failed() {
        let within = Duration::from_secs(10);

        assert_eq!(run_within(shell("echo up"), within).unwrap(), "up\n");
        assert_eq!(
            run_within(shell("echo no such unit >&2; exit 5"), within).unwrap_err(),
            "sh failed: no such unit"
        );
        assert!(run_within(Command::new("/nonexistent/docker"), within).is_err());
    }

    #[test]
    fn a_command_that_hangs_is_killed_with_everything_it_started() {
        let marker =
            std::env::temp_dir().join(format!("nemu-restarter-hung-{}", std::process::id()));
        let started = Instant::now();

        let error = run_within(
            shell(&format!(
                "trap '' TERM; (sleep 1; touch {0}) & sleep 30",
                marker.display()
            )),
            Duration::from_millis(100),
        )
        .unwrap_err();

        assert!(error.contains("did not finish"), "{error}");
        assert!(started.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(1_500));
        assert!(!marker.exists(), "its child kept running");
    }
}
