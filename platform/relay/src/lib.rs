//! The Relay transport (ADR-0001): the Relay client and the sealed-request
//! dispatcher, which maps Relay actions to `nemu-home` operations. It also
//! owns the cloud link: Convex registration and the Controller session.

mod client;
mod dispatch;
pub mod handler;
mod outbox_sink;
pub mod registration;
mod state;
pub mod store;
mod watches;

pub use client::spawn_relay_loop;
pub use state::{ConvexLink, RelayState};
