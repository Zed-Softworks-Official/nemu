#[cfg(target_os = "linux")]
pub(crate) fn lower_this_thread() {
    // SAFETY: `gettid` takes no arguments and cannot fail.
    let tid = unsafe { libc::gettid() };
    let Ok(who) = libc::id_t::try_from(tid) else {
        return;
    };
    // SAFETY: plain integer arguments; on Linux `PRIO_PROCESS` with a thread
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

#[cfg(not(target_os = "linux"))]
pub(crate) fn lower_this_thread() {}
