use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::commissioning_progress::CommissioningProgress;
use crate::events::InterviewStatus;

const FORGOTTEN_AFTER: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Default)]
pub struct DevicesBeingAdded(Mutex<HashMap<Adding, Instant>>);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Adding {
    ZigbeeJoin,
    ZigbeeInterview(String),
    Matter,
}

impl DevicesBeingAdded {
    pub(crate) fn zigbee_join_is_open_for(&self, window: Duration) {
        self.until(Adding::ZigbeeJoin, window);
    }

    pub fn zigbee_interview(&self, external_id: &str, status: &InterviewStatus) {
        let interview = Adding::ZigbeeInterview(external_id.to_owned());
        match status {
            InterviewStatus::Started => self.until(interview, FORGOTTEN_AFTER),
            InterviewStatus::Successful | InterviewStatus::Failed => self.ended(&interview),
        }
    }

    pub fn matter_progress(&self, progress: &CommissioningProgress) {
        match progress {
            CommissioningProgress::Active { .. } => self.until(Adding::Matter, FORGOTTEN_AFTER),
            CommissioningProgress::Completed {} | CommissioningProgress::Failed { .. } => {
                self.matter_ended();
            }
        }
    }

    pub(crate) fn matter_ended(&self) {
        self.ended(&Adding::Matter);
    }

    pub fn any(&self) -> bool {
        self.any_at(Instant::now())
    }

    fn any_at(&self, now: Instant) -> bool {
        let mut adding = self.lock();
        adding.retain(|_, until| now < *until);
        !adding.is_empty()
    }

    fn until(&self, adding: Adding, limit: Duration) {
        self.lock().insert(adding, Instant::now() + limit);
    }

    fn ended(&self, adding: &Adding) {
        self.lock().remove(adding);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<Adding, Instant>> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commissioning_progress::{CommissioningFailureReason, CommissioningStep};

    fn later(seconds: u64) -> Instant {
        Instant::now() + Duration::from_secs(seconds)
    }

    #[test]
    fn an_open_zigbee_join_counts_until_its_time_is_up_or_it_is_closed() {
        let adding = DevicesBeingAdded::default();
        assert!(!adding.any());

        adding.zigbee_join_is_open_for(Duration::from_secs(120));
        assert!(adding.any_at(later(110)));
        assert!(!adding.any_at(later(121)));

        adding.zigbee_join_is_open_for(Duration::from_secs(120));
        adding.zigbee_join_is_open_for(Duration::ZERO);
        assert!(!adding.any());
    }

    #[test]
    fn each_zigbee_interview_counts_until_it_ends_or_is_forgotten() {
        for ends in [&InterviewStatus::Successful, &InterviewStatus::Failed] {
            let adding = DevicesBeingAdded::default();
            adding.zigbee_interview("0xa1", &InterviewStatus::Started);
            adding.zigbee_interview("0xb2", &InterviewStatus::Started);

            adding.zigbee_interview("0xa1", ends);
            assert!(adding.any());
            adding.zigbee_interview("0xb2", ends);
            assert!(!adding.any());
        }
        let adding = DevicesBeingAdded::default();
        adding.zigbee_interview("0xa1", &InterviewStatus::Started);
        assert!(!adding.any_at(later(301)));
    }

    #[test]
    fn matter_counts_from_its_first_step_until_it_ends_or_goes_silent() {
        let step = CommissioningStep::Connecting;
        let active = CommissioningProgress::Active { step };
        let failed = CommissioningProgress::Failed {
            step,
            reason: CommissioningFailureReason::Unreachable,
        };
        for ends in [CommissioningProgress::Completed {}, failed] {
            let adding = DevicesBeingAdded::default();
            adding.matter_progress(&active);
            assert!(adding.any());
            adding.matter_progress(&ends);
            assert!(!adding.any());
        }
        let adding = DevicesBeingAdded::default();
        adding.matter_progress(&active);
        assert!(!adding.any_at(later(301)));
        adding.matter_progress(&active);
        adding.matter_ended();
        assert!(!adding.any());
    }
}
