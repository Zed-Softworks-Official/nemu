//! What a running Home backup holds in Core (ADR-0049): Device management
//! is refused, and Commands to a paused adapter wait for it to resume.
//! Memory only. A backup that ends, however it ends, releases both.

use std::sync::atomic::{AtomicBool, Ordering};

use chrono::{DateTime, Utc};
use tokio::sync::watch;

use crate::devices::Protocol;
use crate::error::Error;

pub const BACKUP_RUNNING: &str = "backup_running";
pub(crate) const BACKUP_RUNNING_MESSAGE: &str = "A backup is running. Try again when it finishes.";

#[derive(Debug)]
pub struct BackupActivity {
    running: AtomicBool,
    blocked: AtomicBool,
    /// Paused adapters: Zigbee, then Matter.
    paused: watch::Sender<[bool; 2]>,
}

impl Default for BackupActivity {
    fn default() -> Self {
        Self {
            running: AtomicBool::new(false),
            blocked: AtomicBool::new(false),
            paused: watch::Sender::new([false; 2]),
        }
    }
}

impl BackupActivity {
    /// Commissioning, removing and renaming Devices wait for the backup.
    pub fn device_management(&self) -> Result<(), Error> {
        if self.blocks_device_management() {
            Err(Error::conflict(BACKUP_RUNNING, BACKUP_RUNNING_MESSAGE))
        } else {
            Ok(())
        }
    }

    pub fn blocks_device_management(&self) -> bool {
        self.blocked.load(Ordering::SeqCst)
    }

    /// True while a backup runs.
    pub fn running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    /// Claims the one backup Core runs at a time. `false` when one runs.
    pub(crate) fn begin(&self) -> bool {
        self.running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    /// Releases everything the backup held.
    pub(crate) fn end(&self) {
        self.blocked.store(false, Ordering::SeqCst);
        self.paused.send_replace([false; 2]);
        self.running.store(false, Ordering::SeqCst);
    }

    pub(crate) fn block_device_management(&self) {
        self.blocked.store(true, Ordering::SeqCst);
    }

    pub(crate) fn pause(&self, protocol: Protocol) {
        self.paused
            .send_modify(|paused| paused[index(protocol)] = true);
    }

    pub(crate) fn resume(&self, protocol: Protocol) {
        self.paused
            .send_modify(|paused| paused[index(protocol)] = false);
    }

    pub fn paused(&self, protocol: Protocol) -> bool {
        self.paused.borrow()[index(protocol)]
    }

    /// Waits while the adapter is paused, but not past `deadline`, the
    /// Command's dispatch window.
    pub(crate) async fn until_running(&self, protocol: Protocol, deadline: DateTime<Utc>) {
        let mut paused = self.paused.subscribe();
        let wait = paused.wait_for(|paused| !paused[index(protocol)]);
        let left = (deadline - Utc::now()).to_std().unwrap_or_default();
        let _ = tokio::time::timeout(left, wait).await;
    }
}

fn index(protocol: Protocol) -> usize {
    match protocol {
        Protocol::Zigbee => 0,
        Protocol::Matter => 1,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use chrono::Utc;

    use super::BackupActivity;
    use crate::devices::Protocol;

    #[tokio::test]
    async fn a_command_waits_only_for_its_own_paused_adapter() {
        let activity = Arc::new(BackupActivity::default());
        activity.pause(Protocol::Zigbee);
        let deadline = Utc::now() + chrono::Duration::seconds(30);

        tokio::time::timeout(
            Duration::from_millis(100),
            activity.until_running(Protocol::Matter, deadline),
        )
        .await
        .expect("Matter is not paused");
        let waiting = {
            let activity = Arc::clone(&activity);
            tokio::spawn(async move { activity.until_running(Protocol::Zigbee, deadline).await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiting.is_finished());

        activity.resume(Protocol::Zigbee);
        tokio::time::timeout(Duration::from_secs(1), waiting)
            .await
            .expect("resumed")
            .unwrap();
    }

    #[tokio::test]
    async fn a_command_stops_waiting_at_its_dispatch_deadline() {
        let activity = BackupActivity::default();
        activity.pause(Protocol::Zigbee);
        let deadline = Utc::now() + chrono::Duration::milliseconds(50);

        tokio::time::timeout(
            Duration::from_secs(1),
            activity.until_running(Protocol::Zigbee, deadline),
        )
        .await
        .expect("the wait ends at the deadline");
    }

    #[test]
    fn ending_a_backup_releases_what_it_held() {
        let activity = BackupActivity::default();
        assert!(activity.begin());
        assert!(!activity.begin(), "one backup at a time");
        activity.block_device_management();
        activity.pause(Protocol::Matter);
        assert_eq!(
            activity.device_management().unwrap_err().code,
            "backup_running"
        );

        activity.end();

        assert!(activity.device_management().is_ok());
        assert!(!activity.paused(Protocol::Matter));
        assert!(activity.begin());
    }
}
