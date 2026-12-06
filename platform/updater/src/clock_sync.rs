//! Whether the host's NTP has synchronized the clock (ADR-0048).
//!
//! Core runs in a container and can't see this, so it asks the Updater over
//! the control socket. The check only reads: it never sets the clock.

use serde::{Deserialize, Serialize};

/// The host clock's NTP synchronization, as the Updater reports it to Core.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClockSync {
    Synchronized,
    NotSynchronized,
    /// The host would not say.
    Unknown,
}

/// Where the Updater reads the host's clock synchronization.
pub trait ClockSyncSource {
    fn clock_sync(&self) -> ClockSync;
}

/// The kernel's own record, which timesyncd, chrony and ntpd all keep: they
/// clear `STA_UNSYNC` while they discipline the clock. This is what
/// `timedatectl`'s `NTPSynchronized` reads too.
pub struct KernelClockSync;

impl ClockSyncSource for KernelClockSync {
    #[cfg(target_os = "linux")]
    fn clock_sync(&self) -> ClockSync {
        // SAFETY: `timex` is a plain C struct of integers, so all-zero bytes are a valid value.
        let mut timex: libc::timex = unsafe { std::mem::zeroed() };
        // `modes` 0 asks the kernel to change nothing, so the call only reads
        // and needs no privilege.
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

/// Reads `adjtimex`'s clock state and status flags.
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
        // TIME_OK with STA_PLL: a daemon disciplines the clock.
        assert_eq!(from_kernel(0, 0x0001), ClockSync::Synchronized);
        // A leap second pending is still synchronized.
        assert_eq!(from_kernel(1, 0x0001), ClockSync::Synchronized);
        // STA_UNSYNC, the kernel's state after boot until NTP syncs.
        assert_eq!(from_kernel(5, 0x0040), ClockSync::NotSynchronized);
        assert_eq!(from_kernel(0, 0x0041), ClockSync::NotSynchronized);
        // TIME_ERROR alone.
        assert_eq!(from_kernel(5, 0), ClockSync::NotSynchronized);
        assert_eq!(from_kernel(-1, 0), ClockSync::Unknown);
    }

    /// Setting the clock needs `CAP_SYS_TIME`. Run unprivileged, the probe
    /// would get `EPERM` and answer unknown if it asked to change anything.
    #[test]
    fn the_kernel_probe_only_reads() {
        // SAFETY: `geteuid` takes no arguments and cannot fail.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        assert_ne!(KernelClockSync.clock_sync(), ClockSync::Unknown);
    }
}
