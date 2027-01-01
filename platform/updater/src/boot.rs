use std::time::Duration;

const BOOT_ID_FILE: &str = "/proc/sys/kernel/random/boot_id";

pub trait Boot {
    fn id(&self) -> Result<String, String>;
    fn uptime(&self) -> Duration;
    fn sleep(&self, duration: Duration);
}

pub(crate) struct KernelBoot;

impl Boot for KernelBoot {
    fn id(&self) -> Result<String, String> {
        std::fs::read_to_string(BOOT_ID_FILE)
            .map(|id| id.trim().to_string())
            .map_err(|error| format!("could not read {BOOT_ID_FILE}: {error}"))
    }

    fn uptime(&self) -> Duration {
        let mut now = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: `now` is a valid timespec that outlives the call, which only writes to it.
        unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut now) };
        Duration::new(
            u64::try_from(now.tv_sec).unwrap_or(0),
            u32::try_from(now.tv_nsec).unwrap_or(0),
        )
    }

    fn sleep(&self, duration: Duration) {
        std::thread::sleep(duration);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uptime_runs_on_from_the_start_of_the_host() {
        let before = KernelBoot.uptime();
        KernelBoot.sleep(Duration::from_millis(20));

        assert!(before > Duration::from_secs(1));
        assert!(KernelBoot.uptime() >= before + Duration::from_millis(20));
    }
}
