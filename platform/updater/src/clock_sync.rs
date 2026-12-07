use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClockSync {
    Synchronized,
    NotSynchronized,
    Unknown,
}

pub trait ClockSyncSource {
    fn clock_sync(&self) -> ClockSync;
}

pub struct KernelClockSync;

impl ClockSyncSource for KernelClockSync {
    #[cfg(target_os = "linux")]
    fn clock_sync(&self) -> ClockSync {
        // SAFETY: `timex` is a plain C struct of integers, so all-zero bytes are a valid value.
        let mut timex: libc::timex = unsafe { std::mem::zeroed() };
        timex.modes = 0;
        // SAFETY: `timex` is a valid, writable `timex` that outlives the call.
        let state = unsafe { libc::adjtimex(&mut timex) };
        from_kernel(state, timex.status)
    }

    #[cfg(not(target_os = "linux"))]
    fn clock_sync(&self) -> ClockSync {
        ClockSync::Unknown
    }
}

#[cfg(target_os = "linux")]
fn from_kernel(state: libc::c_int, status: libc::c_int) -> ClockSync {
    if state < 0 {
        ClockSync::Unknown
    } else if state == libc::TIME_ERROR || status & libc::STA_UNSYNC != 0 {
        ClockSync::NotSynchronized
    } else {
        ClockSync::Synchronized
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::{ClockSync, ClockSyncSource, KernelClockSync, from_kernel};

    #[test]
    fn the_kernels_flags_read_as_a_clock_sync() {
        assert_eq!(from_kernel(0, 0x0001), ClockSync::Synchronized);
        assert_eq!(from_kernel(1, 0x0001), ClockSync::Synchronized);
        assert_eq!(from_kernel(5, 0x0040), ClockSync::NotSynchronized);
        assert_eq!(from_kernel(0, 0x0041), ClockSync::NotSynchronized);
        assert_eq!(from_kernel(5, 0), ClockSync::NotSynchronized);
        assert_eq!(from_kernel(-1, 0), ClockSync::Unknown);
    }

    #[test]
    fn the_kernel_probe_only_reads() {
        // SAFETY: `geteuid` takes no arguments and cannot fail.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        assert_ne!(KernelClockSync.clock_sync(), ClockSync::Unknown);
    }
}
