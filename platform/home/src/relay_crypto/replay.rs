pub(crate) const REPLAY_WINDOW_SIZE: u64 = 64;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReplayWindow {
    pub highest: u64,
    pub(crate) seen: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub(crate) enum ReplayRejection {
    #[error("replayed")]
    Replayed,
    #[error("outside_window")]
    OutsideWindow,
}

impl ReplayWindow {
    pub(crate) fn stored(highest: i64, seen: i64) -> Self {
        Self {
            highest: highest as u64,
            seen: seen as u64,
        }
    }

    pub(crate) fn accept(&self, counter: u64) -> Result<ReplayWindow, ReplayRejection> {
        if counter == 0 {
            return Err(ReplayRejection::OutsideWindow);
        }
        if counter > self.highest {
            let shift = counter - self.highest;
            let seen = if shift >= REPLAY_WINDOW_SIZE {
                0
            } else {
                self.seen << shift
            };
            return Ok(ReplayWindow {
                highest: counter,
                seen: seen | 1,
            });
        }
        let age = self.highest - counter;
        if age >= REPLAY_WINDOW_SIZE {
            return Err(ReplayRejection::OutsideWindow);
        }
        let bit = 1u64 << age;
        if self.seen & bit != 0 {
            return Err(ReplayRejection::Replayed);
        }
        Ok(ReplayWindow {
            highest: self.highest,
            seen: self.seen | bit,
        })
    }
}
