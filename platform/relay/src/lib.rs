//! The Relay transport (ADR-0001): the Relay client and the sealed-request
//! dispatcher, which maps Relay actions to `nemu-home` operations. It also
//! owns the cloud link: Convex registration and the Controller session.

mod claim_window;
mod client;
mod dispatch;
pub mod handler;
pub mod link;
mod outbox_sink;
pub mod registration;
mod state;
pub mod store;
mod tails;
mod watches;

pub use client::spawn_relay_loop;
pub use open_links::{LocalLinkId, MAX_LINKS_PER_CLIENT, OpenLinks, Pushes};
pub use state::{ConvexLink, RelayState};
