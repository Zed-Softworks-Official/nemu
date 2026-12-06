//! Suites that drive Core as its clients reach it: sealed requests on a
//! Local link or over the Relay (`nemu-relay`), and the few plain HTTP
//! routes Core still serves (`nemu-api`). They live in the binary because it
//! is the only crate that depends on both.

mod access_client_tests;
mod approval_tests;
mod automation_attention_tests;
mod automation_run_tests;
mod automation_tests;
mod backup_key_tests;
mod backup_tests;
mod canary_registration_tests;
mod channel_handoff_tests;
mod claim_window_tests;
mod cloud_backup_tests;
mod fake_convex;
mod fixture;
mod health_trend_tests;
mod home_backup_tests;
mod home_timezone_location_tests;
mod invitation_tests;
mod local_link_handler_tests;
mod local_link_tests;
mod local_pairing_tests;
mod relay_subscription_tests;
mod retired_http_tests;
mod routing_tests;
mod service_log_tests;
mod service_status_tests;
mod state_trigger_tests;
mod system_status_tests;
mod time_trigger_tests;
mod updates_tests;
