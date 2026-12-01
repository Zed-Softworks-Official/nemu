//! The Relay transport (ADR-0001): the Relay client and the sealed-request
//! dispatcher, which maps Relay actions to `nemu-home` operations. It also
//! owns the cloud link: Convex registration and the Controller session.

mod client;
mod dispatch;
pub mod handler;
mod handshake;
mod local_links;
mod outbox_sink;
pub mod registration;
mod state;
pub mod store;
mod tails;
mod watches;

pub use client::spawn_relay_loop;
pub use local_links::{LocalLinkId, LocalLinks};
pub use state::{ConvexLink, RelayState};
