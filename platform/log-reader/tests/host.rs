use std::path::PathBuf;
use std::sync::Once;
use std::sync::mpsc::channel;
use std::time::{Duration, Instant};

use log_reader::{HostSource, LogSource, Service};

/// A `docker` that hangs reading a log, and whose follower leaves a child
/// holding its output open after the CLI itself is killed.
const FAKE_DOCKER: &str = r#"#!/bin/sh
case "$*" in
  *nemu-core*)
    sleep 30
    ;;
  *--follow*)
    sleep 30 &
    echo "2026-11-30T12:00:01.000000000Z appended"
    wait
    ;;
  *)
    echo "2026-11-30T12:00:00.000000000Z recent"
    ;;
esac
"#;

fn fake_docker() -> PathBuf {
    static INSTALL: Once = Once::new();
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("fake-docker");
    INSTALL.call_once(|| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(&dir).unwrap();
        let docker = dir.join("docker");
        std::fs::write(&docker, FAKE_DOCKER).unwrap();
        std::fs::set_permissions(&docker, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:{}", dir.display(), std::env::var("PATH").unwrap());
        // SAFETY: every test in this binary sets PATH only here, once, before
        // it spawns a process.
        unsafe { std::env::set_var("PATH", path) };
    });
    dir
}

#[test]
fn a_log_read_that_hangs_gives_up_after_the_read_timeout() {
    let dir = fake_docker();
    let source = HostSource::new(&dir).with_read_timeout(Duration::from_millis(300));
    let started = Instant::now();

    let read = source.recent(Service::Core, None, 10);

    assert!(read.is_err());
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "{:?}",
        started.elapsed()
    );
}

#[test]
fn stopping_a_follow_ends_its_lines_although_a_child_holds_them_open() {
    let dir = fake_docker();
    let source = HostSource::new(&dir);
    let recent = source.recent(Service::Zigbee, None, 10).unwrap();
    assert_eq!(recent.lines, ["recent"]);
    let followed = source.follow(Service::Zigbee, recent.end).unwrap();
    let mut lines = followed.lines;

    assert_eq!(lines.next().as_deref(), Some("appended"));
    (followed.stop)();
    let (ended, rest) = channel();
    std::thread::spawn(move || ended.send(lines.count()));

    assert_eq!(rest.recv_timeout(Duration::from_secs(5)), Ok(0));
}
