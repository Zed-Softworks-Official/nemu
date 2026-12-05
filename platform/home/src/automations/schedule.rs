//! When a Time trigger is next due, and the time facts Automation conditions
//! need, all in the Home timezone.

use chrono::{
    DateTime, Datelike, Days, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, TimeDelta,
    TimeZone, Utc, Weekday, WeekdaySet,
};
use chrono_tz::Tz;
use thiserror::Error;

use crate::capabilities::home_calendar::TimezonePeriod;

/// A Time trigger.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeTrigger {
    /// A time of day on each of the chosen weekdays.
    Weekly { at: NaiveTime, weekdays: WeekdaySet },
    /// One local date and time.
    Once { at: NaiveDateTime },
    /// Sunrise or sunset, shifted by a signed number of minutes.
    Sun(SunTime),
}

pub use super::model::SunEvent;

/// A sun event shifted by `offset_minutes` (negative is earlier).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SunTime {
    pub event: SunEvent,
    pub offset_minutes: i32,
}

/// One end of a time window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowEdge {
    At(NaiveTime),
    Sun(SunTime),
}

/// A daily window from `start` up to `end`. When `end` comes first in the
/// day, the window wraps past midnight (22:00 to 06:00, sunset to sunrise).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TimeWindow {
    pub start: WindowEdge,
    pub end: WindowEdge,
}

/// The Home location, in degrees (north and east positive).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HomeLocation {
    pub latitude: f64,
    pub longitude: f64,
}

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub enum ScheduleError {
    #[error("the Home timezone is not set")]
    TimezoneUnset,
    #[error("unknown IANA timezone")]
    UnknownTimezone,
    #[error("the Home location is not set")]
    LocationUnset,
}

/// The first instant strictly after `after` when `trigger` is due, or `None`
/// when it never is again.
pub fn next_due(
    trigger: &TimeTrigger,
    periods: &[TimezonePeriod],
    location: Option<HomeLocation>,
    after: DateTime<Utc>,
) -> Result<Option<DateTime<Utc>>, ScheduleError> {
    if periods.is_empty() {
        return Err(ScheduleError::TimezoneUnset);
    }
    if matches!(trigger, TimeTrigger::Sun(_)) && location.is_none() {
        return Err(ScheduleError::LocationUnset);
    }
    for (index, period) in periods.iter().enumerate() {
        if period.effective_until.is_some_and(|until| until <= after) {
            continue;
        }
        let tz = parse_timezone(&period.timezone)?;
        let change = Change::around(periods, index, tz)?;
        let from = after.max(period.effective_from);
        // A day early, so a local time that falls before `from` on the
        // period's first local date is still considered.
        let first = from.with_timezone(&tz).date_naive() - Days::new(1);
        let last = period
            .effective_until
            .map_or(first + Days::new(SEARCH_DAYS), |until| {
                until.with_timezone(&tz).date_naive() + Days::new(1)
            });
        // A one-off has one date, however far away.
        let (first, last) = match trigger {
            TimeTrigger::Once { at } => (at.date(), at.date()),
            _ => (first, last),
        };
        for date in first.iter_days().take_while(|date| *date <= last) {
            let Some(due) = occurrence(trigger, location, tz, date) else {
                continue;
            };
            if change.ran_before(trigger, location, date) {
                continue;
            }
            if let Some(cut_short) = change.cut_short(period, date, due) {
                if cut_short > after {
                    return Ok(Some(cut_short));
                }
            } else if due > after && in_period(period, due) {
                return Ok(Some(due));
            }
        }
    }
    Ok(None)
}

/// How a period meets the Home timezone changes on either side of it. A
/// change starts at local midnight in the new timezone, so moving east cuts
/// the last old local date short and moving west repeats the start of the
/// first new one. Each local date still runs a trigger once.
struct Change<'a> {
    /// The period that ended when this one started, with its timezone.
    previous: Option<(&'a TimezonePeriod, Tz)>,
    /// This period's first local date.
    first_date: NaiveDate,
    /// The first local date of the period that starts when this one ends.
    next_first_date: Option<NaiveDate>,
}

impl<'a> Change<'a> {
    fn around(periods: &'a [TimezonePeriod], index: usize, tz: Tz) -> Result<Self, ScheduleError> {
        let period = &periods[index];
        let previous = match index.checked_sub(1).map(|before| &periods[before]) {
            Some(previous) if previous.effective_until == Some(period.effective_from) => {
                Some((previous, parse_timezone(&previous.timezone)?))
            }
            _ => None,
        };
        let next_first_date = match periods.get(index + 1) {
            Some(next) if period.effective_until == Some(next.effective_from) => Some(
                next.effective_from
                    .with_timezone(&parse_timezone(&next.timezone)?)
                    .date_naive(),
            ),
            _ => None,
        };
        Ok(Self {
            previous,
            first_date: period.effective_from.with_timezone(&tz).date_naive(),
            next_first_date,
        })
    }

    /// Whether `trigger` already ran on this period's first local `date`
    /// in the previous timezone, before the change (moving west).
    fn ran_before(
        &self,
        trigger: &TimeTrigger,
        location: Option<HomeLocation>,
        date: NaiveDate,
    ) -> bool {
        date == self.first_date
            && self.previous.is_some_and(|(previous, tz)| {
                occurrence(trigger, location, tz, date).is_some_and(|due| in_period(previous, due))
            })
    }

    /// When `due`, on a local `date` the change cut short (moving east),
    /// falls after the change: it runs at the change instead.
    fn cut_short(
        &self,
        period: &TimezonePeriod,
        date: NaiveDate,
        due: DateTime<Utc>,
    ) -> Option<DateTime<Utc>> {
        let until = period.effective_until?;
        (due >= until && self.next_first_date.is_some_and(|next| date < next)).then_some(until)
    }
}

/// Whether `at` is inside `window` in the Home timezone.
pub fn in_window(
    window: &TimeWindow,
    periods: &[TimezonePeriod],
    location: Option<HomeLocation>,
    at: DateTime<Utc>,
) -> Result<bool, ScheduleError> {
    let uses_sun = [window.start, window.end]
        .iter()
        .any(|edge| matches!(edge, WindowEdge::Sun(_)));
    if uses_sun && location.is_none() {
        return Err(ScheduleError::LocationUnset);
    }
    let tz = timezone_at(periods, at)?;
    let edge_on = |edge: WindowEdge, date: NaiveDate| match edge {
        WindowEdge::At(time) => Some(resolve_local(tz, date.and_time(time))),
        WindowEdge::Sun(sun) => location.and_then(|location| sun_time(sun, date, location, tz)),
    };
    let today = at.with_timezone(&tz).date_naive();
    // The window that opened yesterday may wrap into today.
    for opened in [today - Days::new(1), today] {
        let Some(start) = edge_on(window.start, opened) else {
            continue;
        };
        let end = match edge_on(window.end, opened) {
            Some(end) if end > start => Some(end),
            _ => edge_on(window.end, opened + Days::new(1)),
        };
        if end.is_some_and(|end| start <= at && at < end) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The weekday `at` falls on in the Home timezone.
pub fn weekday_at(periods: &[TimezonePeriod], at: DateTime<Utc>) -> Result<Weekday, ScheduleError> {
    let tz = timezone_at(periods, at)?;
    Ok(at.with_timezone(&tz).weekday())
}

/// The Home timezone in effect at `at`.
fn timezone_at(periods: &[TimezonePeriod], at: DateTime<Utc>) -> Result<Tz, ScheduleError> {
    let period = periods
        .iter()
        .find(|period| in_period(period, at))
        .ok_or(ScheduleError::TimezoneUnset)?;
    parse_timezone(&period.timezone)
}

/// How far an open period is searched. A year covers every weekday set and
/// the longest polar night.
const SEARCH_DAYS: u64 = 400;

/// When `trigger` falls on local `date` in `tz`, if it does.
fn occurrence(
    trigger: &TimeTrigger,
    location: Option<HomeLocation>,
    tz: Tz,
    date: NaiveDate,
) -> Option<DateTime<Utc>> {
    match trigger {
        TimeTrigger::Weekly { at, weekdays } => weekdays
            .contains(date.weekday())
            .then(|| resolve_local(tz, date.and_time(*at))),
        TimeTrigger::Once { at } => (at.date() == date).then(|| resolve_local(tz, *at)),
        TimeTrigger::Sun(sun) => location.and_then(|location| sun_time(*sun, date, location, tz)),
    }
}

/// When `event` happens on local `date` at `location`, or `None` when the
/// sun stays up or down all day (polar day or night).
///
/// This is NOAA's solar calculation (Meeus, *Astronomical Algorithms*),
/// with the usual 0.833° allowance for refraction and the sun's radius,
/// evaluated again at the event so the sun's motion during the day counts.
///
/// The events are those around solar noon nearest local noon on `date` in
/// `tz`. Where the UTC offset and the longitude sit on opposite sides of
/// the date line (Pacific/Apia, Pacific/Kiritimati), that solar day starts
/// on a different UTC date than the local one.
pub fn sun_event(
    event: SunEvent,
    date: NaiveDate,
    location: HomeLocation,
    tz: Tz,
) -> Option<DateTime<Utc>> {
    let solar_noon_minutes = 720.0 - 4.0 * location.longitude;
    let local_noon = resolve_local(tz, date.and_time(NaiveTime::from_hms_opt(12, 0, 0)?));
    let utc_midnight = date.and_time(NaiveTime::MIN).and_utc();
    let solar_noon = utc_midnight + TimeDelta::seconds((solar_noon_minutes * 60.0) as i64);
    let days_off = ((local_noon - solar_noon).num_seconds() as f64 / 86_400.0).round() as i64;
    let midnight = utc_midnight + TimeDelta::days(days_off);
    let midnight_julian_day = midnight.timestamp() as f64 / 86_400.0 + UNIX_EPOCH_JULIAN_DAY;
    // Minutes after that UTC midnight, starting from solar noon.
    let mut minutes = solar_noon_minutes;
    for _ in 0..3 {
        let sun = SolarPosition::at(midnight_julian_day + minutes / 1_440.0);
        let hour_angle = horizon_hour_angle(location.latitude, sun.declination)?;
        let signed = match event {
            SunEvent::Sunrise => hour_angle,
            SunEvent::Sunset => -hour_angle,
        };
        minutes = 720.0 - 4.0 * (location.longitude + signed) - sun.equation_of_time;
    }
    Some(midnight + TimeDelta::seconds((minutes * 60.0).round() as i64))
}

/// A sun event on local `date` in `tz`, shifted by its offset.
fn sun_time(
    sun: SunTime,
    date: NaiveDate,
    location: HomeLocation,
    tz: Tz,
) -> Option<DateTime<Utc>> {
    sun_event(sun.event, date, location, tz)
        .map(|instant| instant + TimeDelta::minutes(i64::from(sun.offset_minutes)))
}

const UNIX_EPOCH_JULIAN_DAY: f64 = 2_440_587.5;
const J2000_JULIAN_DAY: f64 = 2_451_545.0;

/// The sun's declination (degrees) and the equation of time (minutes).
struct SolarPosition {
    declination: f64,
    equation_of_time: f64,
}

impl SolarPosition {
    fn at(julian_day: f64) -> Self {
        let t = (julian_day - J2000_JULIAN_DAY) / 36_525.0;
        let mean_longitude = (280.46646 + t * (36000.76983 + t * 0.000_303_2)).rem_euclid(360.0);
        let mean_anomaly = 357.52911 + t * (35999.05029 - 0.000_153_7 * t);
        let eccentricity = 0.016_708_634 - t * (0.000_042_037 + 0.000_000_126_7 * t);
        let m = mean_anomaly.to_radians();
        let center = m.sin() * (1.914_602 - t * (0.004_817 + 0.000_014 * t))
            + (2.0 * m).sin() * (0.019_993 - 0.000_101 * t)
            + (3.0 * m).sin() * 0.000_289;
        let omega = (125.04 - 1_934.136 * t).to_radians();
        let apparent_longitude =
            (mean_longitude + center - 0.00569 - 0.00478 * omega.sin()).to_radians();
        let mean_obliquity =
            23.0 + (26.0 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001_813))) / 60.0) / 60.0;
        let obliquity = (mean_obliquity + 0.00256 * omega.cos()).to_radians();
        let declination = (obliquity.sin() * apparent_longitude.sin())
            .asin()
            .to_degrees();

        let y = (obliquity / 2.0).tan().powi(2);
        let l0 = mean_longitude.to_radians();
        let equation_of_time = 4.0
            * (y * (2.0 * l0).sin() - 2.0 * eccentricity * m.sin()
                + 4.0 * eccentricity * y * m.sin() * (2.0 * l0).cos()
                - 0.5 * y * y * (4.0 * l0).sin()
                - 1.25 * eccentricity * eccentricity * (2.0 * m).sin())
            .to_degrees();
        Self {
            declination,
            equation_of_time,
        }
    }
}

/// Degrees between solar noon and the sun crossing the horizon, or `None`
/// when it does not cross that day.
fn horizon_hour_angle(latitude: f64, declination: f64) -> Option<f64> {
    let (latitude, declination) = (latitude.to_radians(), declination.to_radians());
    let cosine = (90.833_f64.to_radians().cos() - latitude.sin() * declination.sin())
        / (latitude.cos() * declination.cos());
    (-1.0..=1.0)
        .contains(&cosine)
        .then(|| cosine.acos().to_degrees())
}

fn in_period(period: &TimezonePeriod, instant: DateTime<Utc>) -> bool {
    instant >= period.effective_from && period.effective_until.is_none_or(|until| instant < until)
}

fn parse_timezone(timezone: &str) -> Result<Tz, ScheduleError> {
    timezone.parse().map_err(|_| ScheduleError::UnknownTimezone)
}

/// The instant a local time names. A time that happens twice (fall back)
/// names its first occurrence; a time that is skipped (spring forward)
/// names the first valid instant after it.
fn resolve_local(tz: Tz, local: NaiveDateTime) -> DateTime<Utc> {
    match tz.from_local_datetime(&local) {
        LocalResult::Single(instant) | LocalResult::Ambiguous(instant, _) => {
            instant.with_timezone(&Utc)
        }
        LocalResult::None => first_instant_from(tz, local),
    }
}

/// The earliest instant whose local time in `tz` is at or after `local`.
/// UTC offsets stay within ±26 hours, which brackets the search; local time
/// only moves forward across a gap, so a binary search finds the edge.
fn first_instant_from(tz: Tz, local: NaiveDateTime) -> DateTime<Utc> {
    const BRACKET: i64 = 26 * 3600;
    let is_reached = |seconds: i64| {
        DateTime::from_timestamp(seconds, 0)
            .is_some_and(|instant| instant.with_timezone(&tz).naive_local() >= local)
    };
    let naive = local.and_utc().timestamp();
    let mut early = naive - BRACKET; // local time before `local`
    let mut late = naive + BRACKET; // local time at or after it
    while late - early > 1 {
        let middle = early + (late - early) / 2;
        if is_reached(middle) {
            late = middle;
        } else {
            early = middle;
        }
    }
    DateTime::from_timestamp(late, 0).unwrap_or(DateTime::<Utc>::MAX_UTC)
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn utc(year: i32, month: u32, day: u32, hour: u32, min: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(year, month, day, hour, min, 0)
            .unwrap()
    }

    fn time(hour: u32, min: u32) -> NaiveTime {
        NaiveTime::from_hms_opt(hour, min, 0).unwrap()
    }

    /// One open period in `timezone` since 2020.
    fn home_in(timezone: &str) -> Vec<TimezonePeriod> {
        vec![TimezonePeriod {
            timezone: timezone.to_owned(),
            effective_from: utc(2020, 1, 1, 0, 0),
            effective_until: None,
        }]
    }

    fn weekdays(days: &[Weekday]) -> WeekdaySet {
        days.iter().copied().collect()
    }

    const WORKDAYS: [Weekday; 5] = [
        Weekday::Mon,
        Weekday::Tue,
        Weekday::Wed,
        Weekday::Thu,
        Weekday::Fri,
    ];

    #[test]
    fn weekly_triggers_are_due_at_the_next_chosen_weekday() {
        let seven_on_workdays = TimeTrigger::Weekly {
            at: time(7, 0),
            weekdays: weekdays(&WORKDAYS),
        };
        let sundays_at_nine = TimeTrigger::Weekly {
            at: time(21, 0),
            weekdays: weekdays(&[Weekday::Sun]),
        };
        let never = TimeTrigger::Weekly {
            at: time(7, 0),
            weekdays: WeekdaySet::EMPTY,
        };
        let london = home_in("Europe/London");
        // (trigger, after, expected). London is on BST (UTC+1) in June.
        let cases = [
            // Thursday 06:00 BST: later the same day.
            (
                seven_on_workdays,
                utc(2026, 6, 18, 5, 0),
                Some(utc(2026, 6, 18, 6, 0)),
            ),
            // Exactly at the due time: strictly after, so Friday.
            (
                seven_on_workdays,
                utc(2026, 6, 18, 6, 0),
                Some(utc(2026, 6, 19, 6, 0)),
            ),
            // Friday 09:00 BST: skips the weekend to Monday.
            (
                seven_on_workdays,
                utc(2026, 6, 19, 8, 0),
                Some(utc(2026, 6, 22, 6, 0)),
            ),
            // Winter is GMT.
            (
                seven_on_workdays,
                utc(2026, 12, 4, 12, 0),
                Some(utc(2026, 12, 7, 7, 0)),
            ),
            (
                sundays_at_nine,
                utc(2026, 6, 18, 5, 0),
                Some(utc(2026, 6, 21, 20, 0)),
            ),
            (never, utc(2026, 6, 18, 5, 0), None),
        ];
        for (trigger, after, expected) in cases {
            assert_eq!(
                next_due(&trigger, &london, None, after),
                Ok(expected),
                "{trigger:?} after {after}"
            );
        }
    }

    fn local(year: i32, month: u32, day: u32, hour: u32, min: u32) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(year, month, day)
            .unwrap()
            .and_time(time(hour, min))
    }

    #[test]
    fn one_off_triggers_are_due_once_at_their_local_time() {
        let christmas_eve = TimeTrigger::Once {
            at: local(2026, 12, 24, 18, 0),
        };
        let midsummer = TimeTrigger::Once {
            at: local(2026, 6, 21, 18, 0),
        };
        let london = home_in("Europe/London");
        let cases = [
            (
                christmas_eve,
                utc(2026, 12, 1, 0, 0),
                Some(utc(2026, 12, 24, 18, 0)),
            ),
            (
                christmas_eve,
                utc(2026, 12, 24, 17, 59),
                Some(utc(2026, 12, 24, 18, 0)),
            ),
            (christmas_eve, utc(2026, 12, 24, 18, 0), None),
            (christmas_eve, utc(2027, 1, 1, 0, 0), None),
            // Years ahead is still due, however far the daily search reaches.
            (
                christmas_eve,
                utc(2024, 1, 1, 0, 0),
                Some(utc(2026, 12, 24, 18, 0)),
            ),
            // BST: 18:00 local is 17:00 UTC.
            (
                midsummer,
                utc(2026, 6, 1, 0, 0),
                Some(utc(2026, 6, 21, 17, 0)),
            ),
        ];
        for (trigger, after, expected) in cases {
            assert_eq!(
                next_due(&trigger, &london, None, after),
                Ok(expected),
                "{trigger:?} after {after}"
            );
        }
    }

    #[test]
    fn daylight_saving_skips_run_late_and_repeats_run_once() {
        let daily = |hour, min| TimeTrigger::Weekly {
            at: time(hour, min),
            weekdays: WeekdaySet::ALL,
        };
        let los_angeles = home_in("America/Los_Angeles");
        let cases = [
            // 2026-03-08 02:30 does not exist in Los Angeles: clocks jump
            // from 02:00 PST to 03:00 PDT, so it runs at 03:00 PDT.
            (
                daily(2, 30),
                utc(2026, 3, 8, 0, 0),
                Some(utc(2026, 3, 8, 10, 0)),
            ),
            (
                TimeTrigger::Once {
                    at: local(2026, 3, 8, 2, 30),
                },
                utc(2026, 3, 1, 0, 0),
                Some(utc(2026, 3, 8, 10, 0)),
            ),
            // The day before and after are untouched.
            (
                daily(2, 30),
                utc(2026, 3, 7, 0, 0),
                Some(utc(2026, 3, 7, 10, 30)),
            ),
            (
                daily(2, 30),
                utc(2026, 3, 8, 10, 0),
                Some(utc(2026, 3, 9, 9, 30)),
            ),
            // 2026-11-01 01:30 happens twice: first at 01:30 PDT (08:30 UTC).
            (
                daily(1, 30),
                utc(2026, 11, 1, 7, 0),
                Some(utc(2026, 11, 1, 8, 30)),
            ),
            // The repeat at 01:30 PST (09:30 UTC) is not due; the next is
            // the following day.
            (
                daily(1, 30),
                utc(2026, 11, 1, 8, 30),
                Some(utc(2026, 11, 2, 9, 30)),
            ),
            (
                TimeTrigger::Once {
                    at: local(2026, 11, 1, 1, 30),
                },
                utc(2026, 11, 1, 8, 30),
                None,
            ),
        ];
        for (trigger, after, expected) in cases {
            assert_eq!(
                next_due(&trigger, &los_angeles, None, after),
                Ok(expected),
                "{trigger:?} after {after}"
            );
        }
    }

    /// Every due time from `from` up to `to`, as the Time trigger source
    /// walks them.
    fn due_between(
        trigger: TimeTrigger,
        periods: &[TimezonePeriod],
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Vec<DateTime<Utc>> {
        let mut due = Vec::new();
        let mut after = from;
        while let Ok(Some(at)) = next_due(&trigger, periods, None, after) {
            if at > to {
                break;
            }
            due.push(at);
            after = at;
        }
        due
    }

    /// `first` until midnight on 2026-06-16 in `second`, then `second`.
    fn moved(first: &str, second: &str, change: DateTime<Utc>) -> Vec<TimezonePeriod> {
        vec![
            TimezonePeriod {
                timezone: first.to_owned(),
                effective_from: utc(2026, 1, 1, 0, 0),
                effective_until: Some(change),
            },
            TimezonePeriod {
                timezone: second.to_owned(),
                effective_from: change,
                effective_until: None,
            },
        ]
    }

    #[test]
    fn moving_east_runs_the_cut_short_day_at_the_change() {
        // Midnight in New York on 2026-06-16 is 21:00 on the 15th in Los
        // Angeles, so 22:00 on the 15th never comes in Los Angeles.
        let periods = moved(
            "America/Los_Angeles",
            "America/New_York",
            utc(2026, 6, 16, 4, 0),
        );
        let ten_at_night = TimeTrigger::Weekly {
            at: time(22, 0),
            weekdays: WeekdaySet::ALL,
        };
        let on_the_15th = TimeTrigger::Once {
            at: local(2026, 6, 15, 22, 0),
        };
        assert_eq!(
            due_between(
                ten_at_night,
                &periods,
                utc(2026, 6, 14, 12, 0),
                utc(2026, 6, 18, 12, 0)
            ),
            [
                // 22:00 PDT on the 14th.
                utc(2026, 6, 15, 5, 0),
                // The 15th, at the change.
                utc(2026, 6, 16, 4, 0),
                // 22:00 EDT on the 16th and 17th.
                utc(2026, 6, 17, 2, 0),
                utc(2026, 6, 18, 2, 0),
            ]
        );
        assert_eq!(
            due_between(
                on_the_15th,
                &periods,
                utc(2026, 6, 14, 12, 0),
                utc(2026, 6, 18, 12, 0)
            ),
            [utc(2026, 6, 16, 4, 0)]
        );
    }

    #[test]
    fn moving_west_runs_the_repeated_hours_once() {
        // Midnight in Los Angeles on 2026-06-16 is 03:00 that day in New
        // York, so 00:00 to 03:00 on the 16th comes twice.
        let periods = moved(
            "America/New_York",
            "America/Los_Angeles",
            utc(2026, 6, 16, 7, 0),
        );
        let two_at_night = TimeTrigger::Weekly {
            at: time(2, 0),
            weekdays: WeekdaySet::ALL,
        };
        let five_in_the_morning = TimeTrigger::Weekly {
            at: time(5, 0),
            weekdays: WeekdaySet::ALL,
        };
        let on_the_16th = TimeTrigger::Once {
            at: local(2026, 6, 16, 2, 0),
        };
        let span = (utc(2026, 6, 15, 0, 0), utc(2026, 6, 18, 0, 0));
        assert_eq!(
            due_between(two_at_night, &periods, span.0, span.1),
            [
                // 02:00 EDT on the 15th and 16th.
                utc(2026, 6, 15, 6, 0),
                utc(2026, 6, 16, 6, 0),
                // 02:00 PDT on the 17th; not again on the 16th.
                utc(2026, 6, 17, 9, 0),
            ]
        );
        assert_eq!(
            due_between(five_in_the_morning, &periods, span.0, span.1),
            [
                // 05:00 EDT on the 15th.
                utc(2026, 6, 15, 9, 0),
                // The 16th's 05:00 comes after the change: PDT.
                utc(2026, 6, 16, 12, 0),
                utc(2026, 6, 17, 12, 0),
            ]
        );
        assert_eq!(
            due_between(on_the_16th, &periods, span.0, span.1),
            [utc(2026, 6, 16, 6, 0)]
        );
    }

    #[test]
    fn a_timezone_change_takes_effect_at_the_next_local_midnight() {
        // Los Angeles until midnight in New York on 2026-06-16 (04:00 UTC),
        // as `schedule_timezone_change` records it.
        let moved = vec![
            TimezonePeriod {
                timezone: "America/Los_Angeles".to_owned(),
                effective_from: utc(2026, 1, 1, 8, 0),
                effective_until: Some(utc(2026, 6, 16, 4, 0)),
            },
            TimezonePeriod {
                timezone: "America/New_York".to_owned(),
                effective_from: utc(2026, 6, 16, 4, 0),
                effective_until: None,
            },
        ];
        let seven_daily = TimeTrigger::Weekly {
            at: time(7, 0),
            weekdays: WeekdaySet::ALL,
        };
        let cases = [
            // Before the change: 07:00 PDT.
            (utc(2026, 6, 15, 10, 0), Some(utc(2026, 6, 15, 14, 0))),
            // After 07:00 PDT on the last Los Angeles day: 07:00 EDT next.
            (utc(2026, 6, 15, 18, 0), Some(utc(2026, 6, 16, 11, 0))),
            (utc(2026, 6, 16, 11, 0), Some(utc(2026, 6, 17, 11, 0))),
        ];
        for (after, expected) in cases {
            assert_eq!(
                next_due(&seven_daily, &moved, None, after),
                Ok(expected),
                "after {after}"
            );
        }
        // Before the first period the timezone was unset; the first due
        // time is inside it.
        let late = vec![TimezonePeriod {
            timezone: "Europe/London".to_owned(),
            effective_from: utc(2026, 6, 18, 12, 0),
            effective_until: None,
        }];
        assert_eq!(
            next_due(&seven_daily, &late, None, utc(2026, 6, 1, 0, 0)),
            Ok(Some(utc(2026, 6, 19, 6, 0)))
        );
    }

    #[test]
    fn a_home_without_a_timezone_has_no_schedule() {
        let trigger = TimeTrigger::Once {
            at: local(2026, 12, 24, 18, 0),
        };
        assert_eq!(
            next_due(&trigger, &[], None, utc(2026, 12, 1, 0, 0)),
            Err(ScheduleError::TimezoneUnset)
        );
        assert_eq!(
            next_due(
                &trigger,
                &home_in("Not/A_Zone"),
                None,
                utc(2026, 12, 1, 0, 0)
            ),
            Err(ScheduleError::UnknownTimezone)
        );
    }

    fn sun(event: SunEvent, offset_minutes: i32) -> TimeTrigger {
        TimeTrigger::Sun(SunTime {
            event,
            offset_minutes,
        })
    }

    fn assert_within_two_minutes(
        actual: Option<DateTime<Utc>>,
        expected: DateTime<Utc>,
        case: &str,
    ) {
        let actual = actual.unwrap_or_else(|| panic!("{case}: no event"));
        let error = (actual - expected).num_seconds().abs();
        assert!(
            error <= 120,
            "{case}: {actual} is {error} s from {expected}"
        );
    }

    const LONDON: HomeLocation = HomeLocation {
        latitude: 51.5074,
        longitude: -0.1278,
    };
    const NEW_YORK: HomeLocation = HomeLocation {
        latitude: 40.7128,
        longitude: -74.0060,
    };
    const SYDNEY: HomeLocation = HomeLocation {
        latitude: -33.8688,
        longitude: 151.2093,
    };
    const TROMSO: HomeLocation = HomeLocation {
        latitude: 69.6492,
        longitude: 18.9553,
    };
    const REYKJAVIK: HomeLocation = HomeLocation {
        latitude: 64.1466,
        longitude: -21.9426,
    };

    #[test]
    fn sunrise_and_sunset_match_published_times() {
        use SunEvent::{Sunrise, Sunset};
        // Published local times from timeanddate.com/sun (fetched
        // 2026-12-04), converted to UTC. `after` is local midnight for
        // sunrise and local noon for sunset.
        let cases = [
            (
                "London midsummer",
                "Europe/London",
                LONDON,
                Sunrise,
                utc(2026, 6, 20, 23, 0),
                utc(2026, 6, 21, 3, 43),
            ),
            (
                "London midsummer",
                "Europe/London",
                LONDON,
                Sunset,
                utc(2026, 6, 21, 11, 0),
                utc(2026, 6, 21, 20, 21),
            ),
            (
                "London midwinter",
                "Europe/London",
                LONDON,
                Sunrise,
                utc(2026, 12, 21, 0, 0),
                utc(2026, 12, 21, 8, 3),
            ),
            (
                "London midwinter",
                "Europe/London",
                LONDON,
                Sunset,
                utc(2026, 12, 21, 12, 0),
                utc(2026, 12, 21, 15, 53),
            ),
            (
                "New York spring forward",
                "America/New_York",
                NEW_YORK,
                Sunrise,
                utc(2026, 3, 8, 5, 0),
                utc(2026, 3, 8, 11, 18),
            ),
            (
                "New York spring forward",
                "America/New_York",
                NEW_YORK,
                Sunset,
                utc(2026, 3, 8, 16, 0),
                utc(2026, 3, 8, 22, 55),
            ),
            (
                "New York fall back",
                "America/New_York",
                NEW_YORK,
                Sunrise,
                utc(2026, 11, 1, 4, 0),
                utc(2026, 11, 1, 11, 26),
            ),
            (
                "New York fall back",
                "America/New_York",
                NEW_YORK,
                Sunset,
                utc(2026, 11, 1, 17, 0),
                utc(2026, 11, 1, 21, 52),
            ),
            (
                "Sydney midsummer",
                "Australia/Sydney",
                SYDNEY,
                Sunrise,
                utc(2026, 12, 20, 13, 0),
                utc(2026, 12, 20, 18, 40),
            ),
            (
                "Sydney midsummer",
                "Australia/Sydney",
                SYDNEY,
                Sunset,
                utc(2026, 12, 21, 1, 0),
                utc(2026, 12, 21, 9, 5),
            ),
            (
                "Tromso equinox",
                "Europe/Oslo",
                TROMSO,
                Sunrise,
                utc(2026, 3, 20, 23, 0),
                utc(2026, 3, 21, 4, 39),
            ),
            (
                "Tromso equinox",
                "Europe/Oslo",
                TROMSO,
                Sunset,
                utc(2026, 3, 21, 11, 0),
                utc(2026, 3, 21, 17, 5),
            ),
            (
                "Reykjavik midsummer",
                "Atlantic/Reykjavik",
                REYKJAVIK,
                Sunrise,
                utc(2026, 6, 21, 0, 0),
                utc(2026, 6, 21, 2, 55),
            ),
            // Sets just after midnight, on the next calendar day.
            (
                "Reykjavik midsummer",
                "Atlantic/Reykjavik",
                REYKJAVIK,
                Sunset,
                utc(2026, 6, 21, 12, 0),
                utc(2026, 6, 22, 0, 3),
            ),
        ];
        for (name, timezone, location, event, after, published) in cases {
            let due = next_due(&sun(event, 0), &home_in(timezone), Some(location), after);
            assert_within_two_minutes(due.unwrap(), published, &format!("{name} {event:?}"));
        }
    }

    #[test]
    fn sun_offsets_shift_the_event() {
        let london = home_in("Europe/London");
        let cases = [
            (
                sun(SunEvent::Sunset, 30),
                utc(2026, 6, 21, 11, 0),
                utc(2026, 6, 21, 20, 51),
            ),
            (
                sun(SunEvent::Sunrise, -45),
                utc(2026, 6, 20, 23, 0),
                utc(2026, 6, 21, 2, 58),
            ),
            // An hour before a 08:03 sunrise is still after `after`.
            (
                sun(SunEvent::Sunrise, -60),
                utc(2026, 12, 21, 6, 0),
                utc(2026, 12, 21, 7, 3),
            ),
            // Two hours before is already past, so the next day's.
            (
                sun(SunEvent::Sunrise, -120),
                utc(2026, 12, 21, 6, 30),
                utc(2026, 12, 22, 6, 4),
            ),
        ];
        for (trigger, after, expected) in cases {
            let due = next_due(&trigger, &london, Some(LONDON), after).unwrap();
            assert_within_two_minutes(due, expected, &format!("{trigger:?} after {after}"));
        }
    }

    #[test]
    fn polar_day_and_night_have_no_sun_event() {
        let midsummer = NaiveDate::from_ymd_opt(2026, 6, 21).unwrap();
        let midwinter = NaiveDate::from_ymd_opt(2026, 12, 21).unwrap();
        for date in [midsummer, midwinter] {
            for event in [SunEvent::Sunrise, SunEvent::Sunset] {
                assert_eq!(
                    sun_event(event, date, TROMSO, chrono_tz::Europe::Oslo),
                    None,
                    "{event:?} on {date}"
                );
            }
        }
        // A sun trigger waits for the polar night or day to end.
        let oslo = home_in("Europe/Oslo");
        let sunrise = next_due(
            &sun(SunEvent::Sunrise, 0),
            &oslo,
            Some(TROMSO),
            utc(2026, 12, 21, 0, 0),
        )
        .unwrap()
        .unwrap();
        assert!(
            sunrise > utc(2027, 1, 5, 0, 0) && sunrise < utc(2027, 1, 25, 0, 0),
            "first sunrise after the polar night: {sunrise}"
        );
        let sunset = next_due(
            &sun(SunEvent::Sunset, 0),
            &oslo,
            Some(TROMSO),
            utc(2026, 6, 21, 0, 0),
        )
        .unwrap()
        .unwrap();
        assert!(
            sunset > utc(2026, 7, 15, 0, 0) && sunset < utc(2026, 8, 1, 0, 0),
            "first sunset after the midnight sun: {sunset}"
        );
        // At the pole the sun never crosses the horizon by hour angle, and
        // nothing panics on the singular latitude.
        let pole = HomeLocation {
            latitude: 90.0,
            longitude: 0.0,
        };
        assert_eq!(
            next_due(
                &sun(SunEvent::Sunset, 0),
                &home_in("UTC"),
                Some(pole),
                utc(2026, 4, 1, 0, 0)
            ),
            Ok(None)
        );
    }

    #[test]
    fn sun_triggers_need_the_home_location() {
        assert_eq!(
            next_due(
                &sun(SunEvent::Sunset, 0),
                &home_in("Europe/London"),
                None,
                utc(2026, 6, 21, 0, 0)
            ),
            Err(ScheduleError::LocationUnset)
        );
    }

    fn window(start: WindowEdge, end: WindowEdge) -> TimeWindow {
        TimeWindow { start, end }
    }

    fn sun_edge(event: SunEvent, offset_minutes: i32) -> WindowEdge {
        WindowEdge::Sun(SunTime {
            event,
            offset_minutes,
        })
    }

    #[test]
    fn windows_hold_between_their_edges_and_wrap_past_midnight() {
        let night = window(WindowEdge::At(time(22, 0)), WindowEdge::At(time(6, 0)));
        let office = window(WindowEdge::At(time(8, 0)), WindowEdge::At(time(17, 0)));
        let dark = window(
            sun_edge(SunEvent::Sunset, 0),
            sun_edge(SunEvent::Sunrise, 0),
        );
        let evening = window(sun_edge(SunEvent::Sunset, -30), WindowEdge::At(time(23, 0)));
        let london = home_in("Europe/London");
        // London is on GMT in December and BST (UTC+1) in June. Sunset on
        // 2026-12-21 is 15:53, sunrise on 2026-12-22 about 08:04; sunset on
        // 2026-06-21 is 21:21 BST.
        let cases = [
            (night, utc(2026, 12, 21, 21, 59), false),
            (night, utc(2026, 12, 21, 22, 0), true),
            (night, utc(2026, 12, 21, 23, 30), true),
            (night, utc(2026, 12, 22, 5, 59), true),
            (night, utc(2026, 12, 22, 6, 0), false),
            (night, utc(2026, 12, 22, 12, 0), false),
            (office, utc(2026, 12, 21, 7, 59), false),
            (office, utc(2026, 12, 21, 8, 0), true),
            (office, utc(2026, 12, 21, 16, 59), true),
            (office, utc(2026, 12, 21, 17, 0), false),
            (dark, utc(2026, 12, 21, 12, 0), false),
            (dark, utc(2026, 12, 21, 15, 50), false),
            (dark, utc(2026, 12, 21, 16, 0), true),
            (dark, utc(2026, 12, 21, 23, 0), true),
            (dark, utc(2026, 12, 22, 7, 55), true),
            (dark, utc(2026, 12, 22, 8, 10), false),
            (evening, utc(2026, 6, 21, 19, 45), false),
            (evening, utc(2026, 6, 21, 20, 0), true),
            (evening, utc(2026, 6, 21, 21, 59), true),
            (evening, utc(2026, 6, 21, 22, 0), false),
        ];
        for (window, at, inside) in cases {
            assert_eq!(
                in_window(&window, &london, Some(LONDON), at),
                Ok(inside),
                "{window:?} at {at}"
            );
        }
        // Windows read the Home timezone: 22:00 in Los Angeles is 06:00 UTC.
        assert_eq!(
            in_window(
                &night,
                &home_in("America/Los_Angeles"),
                None,
                utc(2026, 12, 22, 6, 30)
            ),
            Ok(true)
        );
    }

    /// Where the UTC offset and the longitude sit on opposite sides of the
    /// date line, sun events are still those of the local calendar day, and
    /// a sunset-to-sunrise window holds from local midnight to sunrise.
    #[test]
    fn sun_events_follow_the_local_day_across_the_date_line() {
        let dark = window(
            sun_edge(SunEvent::Sunset, 0),
            sun_edge(SunEvent::Sunrise, 0),
        );
        let homes = [
            ("Pacific/Apia", -13.8333, -171.7667),
            ("Pacific/Tongatapu", -21.1393, -175.2049),
            ("Pacific/Kiritimati", 1.8721, -157.4278),
            ("Pacific/Chatham", -43.9535, -176.5597),
        ];
        let date = NaiveDate::from_ymd_opt(2026, 12, 21).unwrap();
        for (timezone, latitude, longitude) in homes {
            let tz: Tz = timezone.parse().unwrap();
            let location = HomeLocation {
                latitude,
                longitude,
            };
            let local = |instant: DateTime<Utc>| instant.with_timezone(&tz).naive_local();
            let sunrise = local(sun_event(SunEvent::Sunrise, date, location, tz).unwrap());
            let sunset = local(sun_event(SunEvent::Sunset, date, location, tz).unwrap());
            assert_eq!(sunrise.date(), date, "{timezone} sunrise {sunrise}");
            assert_eq!(sunset.date(), date, "{timezone} sunset {sunset}");
            assert!(
                (time(5, 0)..time(8, 0)).contains(&sunrise.time()),
                "{timezone} sunrise {sunrise}"
            );
            assert!(
                (time(18, 0)..time(22, 0)).contains(&sunset.time()),
                "{timezone} sunset {sunset}"
            );

            let periods = home_in(timezone);
            let at = |hour, min| resolve_local(tz, date.and_time(time(hour, min)));
            for (instant, inside) in [
                (at(0, 0), true),
                (at(2, 0), true),
                (at(4, 30), true),
                (at(12, 0), false),
                (at(23, 0), true),
            ] {
                assert_eq!(
                    in_window(&dark, &periods, Some(location), instant),
                    Ok(inside),
                    "{timezone} at {}",
                    local(instant)
                );
            }
        }
    }

    #[test]
    fn sun_windows_need_the_location_and_lapse_in_polar_night() {
        let dark = window(
            sun_edge(SunEvent::Sunset, 0),
            sun_edge(SunEvent::Sunrise, 0),
        );
        assert_eq!(
            in_window(
                &dark,
                &home_in("Europe/London"),
                None,
                utc(2026, 12, 21, 20, 0)
            ),
            Err(ScheduleError::LocationUnset)
        );
        // No sunset or sunrise in Tromsø's polar night: the window has no
        // edges, so it does not hold.
        assert_eq!(
            in_window(
                &dark,
                &home_in("Europe/Oslo"),
                Some(TROMSO),
                utc(2026, 12, 21, 20, 0)
            ),
            Ok(false)
        );
        assert_eq!(
            in_window(&dark, &[], Some(LONDON), utc(2026, 12, 21, 20, 0)),
            Err(ScheduleError::TimezoneUnset)
        );
    }

    #[test]
    fn weekdays_are_read_in_the_home_timezone() {
        // Friday 13:00 UTC is already Saturday 01:00 in Auckland.
        let friday_afternoon_utc = utc(2026, 6, 19, 13, 0);
        assert_eq!(
            weekday_at(&home_in("Pacific/Auckland"), friday_afternoon_utc),
            Ok(Weekday::Sat)
        );
        assert_eq!(
            weekday_at(&home_in("Europe/London"), friday_afternoon_utc),
            Ok(Weekday::Fri)
        );
        assert_eq!(
            weekday_at(&[], friday_afternoon_utc),
            Err(ScheduleError::TimezoneUnset)
        );
        // Before the first period the timezone was unset.
        let late = vec![TimezonePeriod {
            timezone: "Europe/London".to_owned(),
            effective_from: utc(2026, 6, 20, 0, 0),
            effective_until: None,
        }];
        assert_eq!(
            weekday_at(&late, friday_afternoon_utc),
            Err(ScheduleError::TimezoneUnset)
        );
    }
}
