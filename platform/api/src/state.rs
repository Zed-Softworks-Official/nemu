use std::ops::Deref;

use nemu_home::Home;

/// What the HTTP and WebSocket routes run on: the Home, plus HTTP-only
/// state.
#[derive(Clone)]
pub struct ApiState {
    pub home: Home,
    /// The running Core's version, for `/api/identify`. The binary passes its
    /// own, since this crate's package version isn't Core's.
    pub version: &'static str,
}

impl Deref for ApiState {
    type Target = Home;

    fn deref(&self) -> &Home {
        &self.home
    }
}
