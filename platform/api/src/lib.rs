//! The HTTP and WebSocket transport (ADR-0023): routes, Local session
//! authentication, and the mapping from domain errors to HTTP responses.
//! Operations live in `nemu-home`; handlers only parse and shape.

mod approvals;
mod audit;
mod auth;
mod devices;
mod error;
mod health;
mod history_budget;
mod history_health;
mod identify;
mod landing;
mod local_access;
mod matter;
mod members;
mod middleware;
mod pairing;
mod rooms;
mod router;
mod service_log_tail;
mod session;
mod state;
mod updates;
mod ws;
mod zigbee;

pub use error::status_of;
pub use router::router;
pub use state::ApiState;
