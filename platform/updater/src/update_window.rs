use std::path::Path;

use chrono::{DateTime, NaiveDate, NaiveTime, TimeDelta, TimeZone, Utc};
use chrono_tz::{GapInfo, Tz};
use serde::{Deserialize, Serialize};

use crate::clock_sync::{ClockSync, ClockSyncSource};
use crate::host_lock::{HostLock, HostLockError};
use crate::install::{Clock, InstallEnv};
use crate::{os_trial, os_update, update};

const WINDOW_FILE: &str = "updater/update-window.json";
const TIME_FORMAT: &str = "%H:%M";
const MINUTES_PER_DAY: i64 = 24 * 60;
const SHORTEST_WINDOW_MINUTES: i64 = 60;
const LEFT_FOR_A_RESTART: TimeDelta = TimeDelta::minutes(30);
const NIGHTS_LOOKED_AT: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "WrittenWindow", into = "WrittenWindow")]
pub struct UpdateWindow {
    start: NaiveTime,
    end: NaiveTime,
    timezone: Tz,
}

#[derive(Serialize, Deserialize)]
struct WrittenWindow {
    start: String,
    end: String,
    timezone: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum UpdateWindowError {
    #[error("the Update window's times must be HH:MM, 00:00 to 23:59")]
    UnreadableTime,
    #[error("the Update window must last at least 1 hour")]
    TooShort,
    #[error("the Update window's timezone is not known")]
    UnknownTimezone,
}

impl UpdateWindow {
    pub fn parse(start: &str, end: &str, timezone: &str) -> Result<Self, UpdateWindowError> {
        let time = |text: &str| {
            NaiveTime::parse_from_str(text, TIME_FORMAT)
                .ok()
                .filter(|time| time.format(TIME_FORMAT).to_string() == text)
                .ok_or(UpdateWindowError::UnreadableTime)
        };
        let (start, end) = (time(start)?, time(end)?);
        let minutes = (end - start).num_minutes().rem_euclid(MINUTES_PER_DAY);
        if minutes < SHORTEST_WINDOW_MINUTES {
            return Err(UpdateWindowError::TooShort);
        }
        let timezone = timezone
            .parse()
            .map_err(|_| UpdateWindowError::UnknownTimezone)?;
        Ok(Self {
            start,
            end,
            timezone,
        })
    }

    pub(crate) fn stored(controller_dir: &Path) -> Self {
        update::read(&controller_dir.join(WINDOW_FILE)).unwrap_or_default()
    }

    pub(crate) fn store(&self, controller_dir: &Path) -> Result<(), String> {
        let path = controller_dir.join(WINDOW_FILE);
        if update::read(&path).as_ref() == Some(self) {
            return Ok(());
        }
        update::write(&path, self)
    }

    fn openings(&self, now: DateTime<Utc>) -> impl Iterator<Item = Opening> {
        let today = now.with_timezone(&self.timezone).date_naive();
        let yesterday = today.pred_opt().unwrap_or(today);
        yesterday
            .iter_days()
            .take(NIGHTS_LOOKED_AT)
            .filter_map(|date| self.opening_on(date))
    }

    fn opening_on(&self, date: NaiveDate) -> Option<Opening> {
        let end_date = if self.end > self.start {
            date
        } else {
            date.succ_opt()?
        };
        Some(Opening {
            opens: self.first_instant_at(date, self.start)?,
            closes: self.first_instant_at(end_date, self.end)?,
        })
    }

    fn first_instant_at(&self, date: NaiveDate, time: NaiveTime) -> Option<DateTime<Utc>> {
        let local = date.and_time(time);
        self.timezone
            .from_local_datetime(&local)
            .earliest()
            .or_else(|| GapInfo::new(&local, &self.timezone)?.end)
            .map(|instant| instant.to_utc())
    }
}

impl Default for UpdateWindow {
    fn default() -> Self {
        Self::parse("03:00", "05:00", "UTC").expect("the default Update window is valid")
    }
}

impl TryFrom<WrittenWindow> for UpdateWindow {
    type Error = UpdateWindowError;

    fn try_from(written: WrittenWindow) -> Result<Self, Self::Error> {
        Self::parse(&written.start, &written.end, &written.timezone)
    }
}

impl From<UpdateWindow> for WrittenWindow {
    fn from(window: UpdateWindow) -> Self {
        let time = |time: NaiveTime| time.format(TIME_FORMAT).to_string();
        Self {
            start: time(window.start),
            end: time(window.end),
            timezone: window.timezone.name().to_string(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Opening {
    opens: DateTime<Utc>,
    closes: DateTime<Utc>,
}

impl Opening {
    fn contains(&self, at: DateTime<Utc>) -> bool {
        self.opens <= at && at < self.closes
    }

    fn allows(
        &self,
        at: DateTime<Utc>,
        failed_at: Option<DateTime<Utc>>,
    ) -> Result<(), WaitReason> {
        if !self.contains(at) {
            Err(WaitReason::WindowClosed)
        } else if failed_at.is_some_and(|failed_at| self.contains(failed_at)) {
            Err(WaitReason::FailedInThisWindow)
        } else if self.closes - at < LEFT_FOR_A_RESTART {
            Err(WaitReason::TooLittleLeft)
        } else {
            Ok(())
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum WaitReason {
    ClockNotTrusted,
    WindowClosed,
    FailedInThisWindow,
    TooLittleLeft,
    Host(HostLockError),
    Commissioning,
}

pub(crate) struct Circumstances<'a> {
    pub(crate) trusted_now: Option<DateTime<Utc>>,
    pub(crate) window: &'a UpdateWindow,
    pub(crate) failed_at: Option<DateTime<Utc>>,
    pub(crate) host: Result<(), HostLockError>,
    pub(crate) commissioning: bool,
}

pub(crate) fn may_restart(circumstances: Circumstances<'_>) -> Result<(), WaitReason> {
    let now = circumstances
        .trusted_now
        .ok_or(WaitReason::ClockNotTrusted)?;
    circumstances
        .window
        .openings(now)
        .find(|opening| opening.contains(now))
        .ok_or(WaitReason::WindowClosed)?
        .allows(now, circumstances.failed_at)?;
    circumstances.host.map_err(WaitReason::Host)?;
    if circumstances.commissioning {
        return Err(WaitReason::Commissioning);
    }
    Ok(())
}

pub(crate) fn next_restart(
    window: &UpdateWindow,
    now: DateTime<Utc>,
    failed_at: Option<DateTime<Utc>>,
) -> Option<DateTime<Utc>> {
    window.openings(now).find_map(|opening| {
        let at = opening.opens.max(now);
        opening.allows(at, failed_at).ok().map(|()| at)
    })
}

pub(crate) fn trusted_now(
    clock: &dyn Clock,
    clock_sync: &dyn ClockSyncSource,
) -> Option<DateTime<Utc>> {
    if clock_sync.clock_sync() != ClockSync::Synchronized {
        return None;
    }
    at_unix_seconds(clock.now())
}

pub(crate) fn at_unix_seconds(seconds: u64) -> Option<DateTime<Utc>> {
    DateTime::from_timestamp(i64::try_from(seconds).ok()?, 0)
}

pub(crate) fn restart_when_due(
    controller_dir: &Path,
    env: &InstallEnv<'_>,
    clock_sync: &dyn ClockSyncSource,
) -> Result<(), String> {
    if !os_update::record(controller_dir).is_some_and(|update| update.is_ready()) {
        return Ok(());
    }
    let may_restart_now = |host: Result<(), HostLockError>, commissioning: bool| {
        may_restart(Circumstances {
            trusted_now: trusted_now(env.clock, clock_sync),
            window: &UpdateWindow::stored(controller_dir),
            failed_at: os_update::start_failed_at(controller_dir),
            host,
            commissioning,
        })
        .is_ok()
    };
    let commissioning = env.health.before_install().commissioning;
    if !may_restart_now(HostLock::look(controller_dir), commissioning) {
        return Ok(());
    }
    let accepted = os_trial::accept(controller_dir, env.health)?;
    if !may_restart_now(Ok(()), false) {
        return Ok(());
    }
    eprintln!("updater: restarting for an OS update inside the Update window");
    accepted.install(controller_dir, env)
}

#[cfg(test)]
#[path = "update_window_tests.rs"]
mod tests;
