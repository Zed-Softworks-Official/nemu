//! Suites that drive Core through both client transports at once: the LAN
//! HTTP router (`nemu-api`) and the Relay handler (`nemu-relay`). They live
//! in the binary because it is the only crate that depends on both.

mod approval_tests;
mod claim_window_tests;
mod health_trend_tests;
mod invitation_tests;
mod local_access_tests;
mod local_link_handler_tests;
mod local_link_tests;
mod local_pairing_tests;
mod routing_tests;
mod service_log_tests;
mod service_status_tests;
mod system_status_tests;
mod updates_tests;
