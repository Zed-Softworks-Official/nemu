use std::sync::Arc;

use crate::shared_ping::SharedPing;

pub trait RestarterControl: Send + Sync {
    fn answers(&self) -> bool;
}

#[derive(Debug, Default)]
pub struct MissingRestarter;

impl RestarterControl for MissingRestarter {
    fn answers(&self) -> bool {
        false
    }
}

static PING: SharedPing = SharedPing::new();

pub async fn answers(restarter: &Arc<dyn RestarterControl>) -> bool {
    let restarter = Arc::clone(restarter);
    PING.ask(move || restarter.answers()).await
}
