use nemu_home::Home;

#[derive(Clone)]
pub struct ApiState {
    pub home: Home,
    pub version: &'static str,
}
