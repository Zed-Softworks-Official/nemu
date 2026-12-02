use nemu_home::Home;

/// What `health` and `identify` run on: the Home, plus Core's version.
#[derive(Clone)]
pub struct ApiState {
    pub home: Home,
    /// The running Core's version, for `/api/identify`. The binary passes its
    /// own, since this crate's package version isn't Core's.
    pub version: &'static str,
}
