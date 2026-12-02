//! Core's plain HTTP server on the Home network (ADR-0044): the public
//! `health` probe, `identify`, and an explicit incompatibility error for
//! every route an older client still asks. Access Clients reach everything
//! else through sealed requests on a Local link (Core's `/link` WebSocket,
//! or a browser's WebRTC data channel) or over the Relay.

mod error;
mod health;
mod identify;
mod router;
mod state;

pub use router::router;
pub use state::ApiState;
