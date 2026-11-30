//! Test doubles for crates that test against a [`Home`] (behind the
//! `test-support` feature). They stand in for the adapters and the host
//! Updater exactly as an unconfigured MQTT client and a missing Updater
//! socket behave, so tests see the same results they always have.

use std::sync::Arc;

use serde_json::{Value as JsonValue, json};

use crate::command_publisher::{CommandPublisher, PublishFuture};
use crate::crypto::{ControllerEncryptionKey, ControllerKeypair};
use crate::devices::Protocol;
use crate::identity::ControllerIdentity;
use crate::state::{DbPool, HealthFlags, Home};
use crate::updater_control::{
    ReleaseStatus, SwitchChannelOutcome, UPDATER_UNAVAILABLE, UpdaterControl,
};

/// A [`CommandPublisher`] with no bridges configured: every publish fails
/// as it would on an MQTT client with no bridge for the protocol, and
/// cancelling a commission has nothing to cancel.
#[derive(Debug, Default)]
pub struct NullPublisher;

fn not_configured<T>(protocol: Protocol) -> Result<T, String> {
    Err(format!("{protocol} bridge is not configured"))
}

impl CommandPublisher for NullPublisher {
    fn publish_set<'a>(
        &'a self,
        protocol: Protocol,
        _topic_id: &'a str,
        _payload: &'a JsonValue,
        _command_id: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(async move { not_configured(protocol) })
    }

    fn permit_join(&self, _seconds: u32) -> PublishFuture<'_, ()> {
        Box::pin(async { not_configured(Protocol::Zigbee) })
    }

    fn rename_device<'a>(
        &'a self,
        protocol: Protocol,
        _from: &'a str,
        _to: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(async move { not_configured(protocol) })
    }

    fn remove_device<'a>(
        &'a self,
        protocol: Protocol,
        _external_id: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(async move { not_configured(protocol) })
    }

    fn commission(&self, _payload: JsonValue) -> PublishFuture<'_, JsonValue> {
        Box::pin(async { not_configured(Protocol::Matter) })
    }

    fn cancel_commission(&self) -> PublishFuture<'_, JsonValue> {
        Box::pin(async { Ok(json!({ "status": "ok" })) })
    }
}

/// An [`UpdaterControl`] whose socket is missing: unavailable, and never in
/// maintenance.
#[derive(Debug, Default)]
pub struct MissingUpdater;

impl UpdaterControl for MissingUpdater {
    fn status(&self) -> Result<ReleaseStatus, String> {
        Err(UPDATER_UNAVAILABLE.to_string())
    }

    fn install(&self, _platform_version: Option<&str>) -> Result<(), String> {
        Err(UPDATER_UNAVAILABLE.to_string())
    }

    fn rollback(&self) -> Result<(), String> {
        Err(UPDATER_UNAVAILABLE.to_string())
    }

    fn switch_channel(&self, channel: &str) -> Result<SwitchChannelOutcome, String> {
        if channel != "stable" && channel != "canary" {
            return Err(format!("unknown Release channel: {channel}"));
        }
        Err(UPDATER_UNAVAILABLE.to_string())
    }

    fn maintenance_mode(&self) -> bool {
        false
    }
}

/// A [`Home`] over `pool` with the doubles above, a fresh Controller
/// identity named `controller_id`, and no Account verifier.
pub fn home(pool: DbPool, controller_id: &str) -> Home {
    Home {
        db: pool.clone(),
        history_query_pool: pool.clone(),
        history_query_slots: Arc::new(tokio::sync::Semaphore::new(1)),
        history_cursors: Arc::default(),
        registry: Arc::new(crate::devices::registry::DeviceRegistry::new()),
        state_cache: Arc::new(crate::devices::state_cache::StateCache::new()),
        capabilities: Arc::new(crate::capabilities::CapabilityService::new(
            pool.clone(),
            pool,
        )),
        commands: Arc::new(NullPublisher),
        events: tokio::sync::broadcast::channel(8).0,
        health: Arc::new(HealthFlags::default()),
        identity: Arc::new(ControllerIdentity {
            controller_id: controller_id.to_string(),
            name: "Test Home".to_string(),
            keypair: ControllerKeypair::generate(),
            encryption_key: ControllerEncryptionKey::generate(),
        }),
        updater: Arc::new(MissingUpdater),
        pairing_runs: Arc::default(),
        local_sessions: Arc::default(),
        approvals: Arc::default(),
        account_verifier: None,
    }
}
