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
