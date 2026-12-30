use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};

use tokio::sync::watch;

const ANSWER_DEADLINE: std::time::Duration = std::time::Duration::from_secs(3);

pub(crate) struct SharedPing {
    in_flight: Mutex<Option<watch::Receiver<Option<bool>>>>,
    out: AtomicBool,
}

struct PingOut(&'static AtomicBool);

impl Drop for PingOut {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl SharedPing {
    pub(crate) const fn new() -> Self {
        Self {
            in_flight: Mutex::new(None),
            out: AtomicBool::new(false),
        }
    }

    pub(crate) async fn ask(&'static self, ping: impl FnOnce() -> bool + Send + 'static) -> bool {
        let mut answer = {
            let mut in_flight = self
                .in_flight
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            match in_flight.as_ref() {
                Some(answer) if answer.has_changed().is_ok() => answer.clone(),
                _ => {
                    let (send, answer) = watch::channel(None);
                    *in_flight = Some(answer.clone());
                    tokio::spawn(self.run(ping, send));
                    answer
                }
            }
        };
        matches!(
            answer
                .wait_for(Option::is_some)
                .await
                .map(|answered| *answered),
            Ok(Some(true))
        )
    }

    async fn run(
        &'static self,
        ping: impl FnOnce() -> bool + Send + 'static,
        send: watch::Sender<Option<bool>>,
    ) {
        let answered = if self.out.swap(true, Ordering::AcqRel) {
            false
        } else {
            let out = PingOut(&self.out);
            let ping = tokio::task::spawn_blocking(move || {
                let _out = out;
                ping()
            });
            matches!(
                tokio::time::timeout(ANSWER_DEADLINE, ping).await,
                Ok(Ok(true))
            )
        };
        *self
            .in_flight
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = None;
        let _ = send.send(Some(answered));
    }

    #[cfg(test)]
    pub(crate) fn is_out(&self) -> bool {
        self.out.load(Ordering::Acquire)
    }
}
