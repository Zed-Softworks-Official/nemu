use std::sync::atomic::{AtomicI64, Ordering};

use chrono::{DateTime, Utc};

use crate::cache::{Cache, Namespace};

#[derive(Debug)]
pub(crate) struct HistoryHorizon(AtomicI64);

impl Default for HistoryHorizon {
    fn default() -> Self {
        Self(AtomicI64::new(i64::MIN))
    }
}

impl HistoryHorizon {
    pub(crate) fn extend(&self, end: DateTime<Utc>) {
        self.0.fetch_max(end.timestamp_micros(), Ordering::SeqCst);
    }

    fn reaches(&self, instant: DateTime<Utc>) -> bool {
        instant.timestamp_micros() < self.0.load(Ordering::SeqCst)
    }
}

pub(crate) fn current_period_start(
    now: DateTime<Utc>,
    home_day_start: Option<DateTime<Utc>>,
) -> DateTime<Utc> {
    let utc_day_start = now
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .map_or(now, |midnight| midnight.and_utc());
    home_day_start.map_or(utc_day_start, |home| home.min(utc_day_start))
}

pub(crate) async fn after_write(
    cache: &Cache,
    horizon: &HistoryHorizon,
    earliest: Option<DateTime<Utc>>,
) {
    if earliest.is_some_and(|instant| horizon.reaches(instant)) {
        cache.forget(Namespace::History).await;
    }
}
