//! Backups run at low CPU and IO priority, so the Home stays responsive.

/// Lowers the calling thread to nice 19 and the idle IO class. Best effort:
/// a host that refuses keeps the normal priority.
pub(crate) fn lower_this_thread() {
    // SAFETY: `gettid` takes no arguments and cannot fail.
    let tid = unsafe { libc::gettid() };
    let Ok(who) = libc::id_t::try_from(tid) else {
        return;
    };
    // SAFETY: plain integer arguments; on Linux `PRIO_PROCESS` with a thread
    // id applies to that thread only.
    unsafe { libc::setpriority(libc::PRIO_PROCESS, who, 19) };
    const IOPRIO_WHO_PROCESS: libc::c_long = 1;
    const IOPRIO_CLASS_IDLE: libc::c_long = 3;
    const IOPRIO_CLASS_SHIFT: libc::c_long = 13;
    // SAFETY: `ioprio_set` takes three integers and touches no memory.
    unsafe {
        libc::syscall(
            libc::SYS_ioprio_set,
            IOPRIO_WHO_PROCESS,
            libc::c_long::from(tid),
            IOPRIO_CLASS_IDLE << IOPRIO_CLASS_SHIFT,
        )
    };
}
