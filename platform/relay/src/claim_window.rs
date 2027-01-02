use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::{Value as JsonValue, json};
use tokio::task::JoinHandle;
use tracing::warn;

use crate::registration::ControllerSessions;
use nemu_home::host_time::HostTime;
use nemu_home::pairing::claim::{self, ClaimStatus};
use nemu_home::{DbPool, Home};

const CHECK_INTERVAL: Duration = Duration::from_secs(2);
/// The closing time is worked out from two clocks read one after the other, so
/// it differs by milliseconds from one check to the next.
const CLOSING_TIME_JITTER: chrono::Duration = chrono::Duration::seconds(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ClaimWindowReport {
    Open { closes_at: DateTime<Utc> },
    Closed,
}

impl ClaimWindowReport {
    fn of(status: &ClaimStatus) -> Self {
        match status {
            ClaimStatus::Open { expires_at } => Self::Open {
                closes_at: *expires_at,
            },
            ClaimStatus::Claimed { .. } | ClaimStatus::Closed => Self::Closed,
        }
    }

    fn repeats(self, earlier: Self) -> bool {
        match (self, earlier) {
            (Self::Open { closes_at }, Self::Open { closes_at: earlier }) => {
                (closes_at - earlier).abs() < CLOSING_TIME_JITTER
            }
            _ => self == earlier,
        }
    }

    fn body(self) -> JsonValue {
        match self {
            Self::Open { closes_at } => {
                json!({ "open": true, "closesAt": closes_at.timestamp_millis() })
            }
            Self::Closed => json!({ "open": false }),
        }
    }
}

type BoxFuture<'a> = Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>>;

pub(crate) trait ClaimWindowSink: Send + Sync {
    fn report(&self, report: ClaimWindowReport) -> BoxFuture<'_>;
}

struct HttpSink {
    url: String,
    sessions: Arc<ControllerSessions>,
}

impl ClaimWindowSink for HttpSink {
    fn report(&self, report: ClaimWindowReport) -> BoxFuture<'_> {
        Box::pin(async move {
            let response = self.sessions.post(&self.url, &report.body()).await?;
            if response.status().is_success() {
                Ok(())
            } else {
                Err(format!("claim-window failed ({})", response.status()))
            }
        })
    }
}

#[derive(Default)]
pub(crate) struct ClaimWindowReporter {
    reported: Option<ClaimWindowReport>,
}

impl ClaimWindowReporter {
    pub(crate) async fn check(
        &mut self,
        db: &DbPool,
        sink: &dyn ClaimWindowSink,
        now: HostTime,
    ) -> Result<(), String> {
        let report = ClaimWindowReport::of(&claim::status(db, now).await?);
        if self
            .reported
            .is_some_and(|reported| report.repeats(reported))
        {
            return Ok(());
        }
        sink.report(report).await?;
        self.reported = Some(report);
        Ok(())
    }
}

pub(crate) fn spawn_claim_window_reports(
    home: Home,
    site_url: &str,
    sessions: Arc<ControllerSessions>,
) -> JoinHandle<()> {
    let sink = HttpSink {
        url: format!(
            "{}/controllers/claim-window",
            site_url.trim_end_matches('/')
        ),
        sessions: Arc::clone(&sessions),
    };
    sessions.spawn_until_retired(async move {
        let mut reporter = ClaimWindowReporter::default();
        let mut failing = false;
        loop {
            match reporter
                .check(&home.db, &sink, home.system.host_time())
                .await {
                Ok(()) => failing = false,
                Err(error) if !failing => {
                    failing = true;
                    warn!(%error, url = %sink.url, "reporting the Claim window to Convex failed; retrying");
                }
                Err(_) => {}
            }
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use nemu_home::test_support::{HOME_TABLES, clear_memberships, host_time, test_pool};

    #[derive(Default)]
    struct FakeConvex {
        reports: Mutex<Vec<ClaimWindowReport>>,
        refuse: Mutex<bool>,
    }

    impl FakeConvex {
        fn reports(&self) -> Vec<ClaimWindowReport> {
            self.reports.lock().unwrap().clone()
        }
    }

    impl ClaimWindowSink for FakeConvex {
        fn report(&self, report: ClaimWindowReport) -> BoxFuture<'_> {
            Box::pin(async move {
                if *self.refuse.lock().unwrap() {
                    return Err("unreachable".to_string());
                }
                self.reports.lock().unwrap().push(report);
                Ok(())
            })
        }
    }

    fn fresh_controller_id() -> String {
        format!("nemu_{}", uuid::Uuid::new_v4().simple())
    }

    fn now() -> DateTime<Utc> {
        chrono::SubsecRound::trunc_subsecs(Utc::now(), 6)
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_window_opened_at_registration_reaches_convex_once() {
        let _home = HOME_TABLES.lock().await;
        let pool = test_pool();
        clear_memberships(&pool).await;
        let now = now();
        let closes_at =
            claim::record_registration(&pool, &fresh_controller_id(), host_time(now, None))
                .await
                .unwrap()
                .expect("the first registration opens the window");
        let convex = FakeConvex::default();
        let mut reporter = ClaimWindowReporter::default();

        reporter
            .check(&pool, &convex, host_time(now, None))
            .await
            .unwrap();
        reporter
            .check(&pool, &convex, host_time(now, None))
            .await
            .unwrap();

        assert_eq!(convex.reports(), [ClaimWindowReport::Open { closes_at }]);
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_window_closing_and_reopened_from_the_cli_reaches_convex() {
        let _home = HOME_TABLES.lock().await;
        let pool = test_pool();
        clear_memberships(&pool).await;
        let controller_id = fresh_controller_id();
        let opened = now();
        let closes_at = claim::record_registration(&pool, &controller_id, host_time(opened, None))
            .await
            .unwrap()
            .unwrap();
        let convex = FakeConvex::default();
        let mut reporter = ClaimWindowReporter::default();
        reporter
            .check(&pool, &convex, host_time(opened, None))
            .await
            .unwrap();

        let later = closes_at + chrono::Duration::minutes(1);
        reporter
            .check(&pool, &convex, host_time(later, None))
            .await
            .unwrap();
        let claim::OpenOutcome::Opened {
            expires_at: reopened_until,
        } = claim::open_from_host(&pool, &controller_id, host_time(later, None))
            .await
            .unwrap()
        else {
            panic!("the host reopens the window of a registered, unclaimed Home");
        };
        reporter
            .check(&pool, &convex, host_time(later, None))
            .await
            .unwrap();

        assert_eq!(
            convex.reports(),
            [
                ClaimWindowReport::Open { closes_at },
                ClaimWindowReport::Closed,
                ClaimWindowReport::Open {
                    closes_at: reopened_until
                },
            ]
        );
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_report_convex_refused_is_sent_again() {
        let _home = HOME_TABLES.lock().await;
        let pool = test_pool();
        clear_memberships(&pool).await;
        let now = now();
        let closes_at =
            claim::record_registration(&pool, &fresh_controller_id(), host_time(now, None))
                .await
                .unwrap()
                .unwrap();
        let convex = FakeConvex::default();
        let mut reporter = ClaimWindowReporter::default();

        *convex.refuse.lock().unwrap() = true;
        assert!(
            reporter
                .check(&pool, &convex, host_time(now, None))
                .await
                .is_err()
        );
        *convex.refuse.lock().unwrap() = false;
        reporter
            .check(&pool, &convex, host_time(now, None))
            .await
            .unwrap();

        assert_eq!(convex.reports(), [ClaimWindowReport::Open { closes_at }]);
    }

    #[tokio::test]
    #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
    async fn a_clock_correction_reaches_convex_once_and_clock_jitter_never() {
        let _home = HOME_TABLES.lock().await;
        let pool = test_pool();
        clear_memberships(&pool).await;
        let opened = host_time(now(), Some(uuid::Uuid::from_u128(1)));
        let closes_at = claim::record_registration(&pool, &fresh_controller_id(), opened)
            .await
            .unwrap()
            .unwrap();
        let convex = FakeConvex::default();
        let mut reporter = ClaimWindowReporter::default();
        let corrected = opened.with_clock_moved(chrono::Duration::days(1));

        for clock in [opened, corrected] {
            for (check, jitter_ms) in [0, 9, -9, 4].into_iter().enumerate() {
                let now = clock
                    .after(CHECK_INTERVAL * check as u32)
                    .with_clock_moved(chrono::Duration::milliseconds(jitter_ms));
                reporter.check(&pool, &convex, now).await.unwrap();
            }
        }

        assert_eq!(
            convex.reports(),
            [
                ClaimWindowReport::Open { closes_at },
                ClaimWindowReport::Open {
                    closes_at: closes_at + chrono::Duration::days(1)
                },
            ]
        );
    }

    #[test]
    fn convex_reads_the_window_as_open_until_or_closed() {
        let closes_at = DateTime::from_timestamp_millis(1_780_000_000_000).unwrap();
        assert_eq!(
            ClaimWindowReport::Open { closes_at }.body(),
            json!({ "open": true, "closesAt": 1_780_000_000_000_i64 })
        );
        assert_eq!(ClaimWindowReport::Closed.body(), json!({ "open": false }));
    }
}
