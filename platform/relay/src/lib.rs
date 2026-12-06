//! The Relay transport (ADR-0001): the Relay client and the sealed-request
//! dispatcher, which maps Controller requests to `nemu-home` operations. It
//! also owns the cloud link: Convex registration and the Controller session.

mod canary;
mod claim_window;
mod client;
pub mod cloud_backup_link;
mod dispatch;
pub mod handler;
mod handshake;
pub mod link;
pub mod live;
mod open_links;
mod outbox_sink;
pub mod registration;
mod state;
pub mod store;
mod tails;
mod watches;

pub use canary::{CANARY_CONVEX_SITE_URL_SETTING, CanaryRegistration};
pub use client::spawn_relay_loop;
pub use nemu_home::pairing::outbox::ConvexDeployment;
pub use open_links::{LocalLinkId, MAX_LINKS_PER_CLIENT, OpenLinks, Pushes};
pub use state::{ConvexLink, RelayState};
