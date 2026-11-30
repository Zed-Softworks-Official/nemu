//! How the domain reaches the adapters. `nemu-mqtt` implements
//! [`CommandPublisher`] over the MQTT bridges; the domain never sees MQTT.

use std::future::Future;
use std::pin::Pin;

use serde_json::Value as JsonValue;

use crate::devices::Protocol;

/// A publish or bridge request in flight. Errors are messages for logs and
/// error bodies.
pub type PublishFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

/// Sends Commands and bridge requests to the adapter behind a [`Protocol`].
pub trait CommandPublisher: Send + Sync {
    /// Sends a Command's set payload to the Device at `topic_id`.
    fn publish_set<'a>(
        &'a self,
        protocol: Protocol,
        topic_id: &'a str,
        payload: &'a JsonValue,
        command_id: &'a str,
    ) -> PublishFuture<'a, ()>;

    /// Opens the Zigbee network for joining.
    fn permit_join(&self, seconds: u32) -> PublishFuture<'_, ()>;

    /// Renames a Device (or a Matter outlet, `nodeId#outlet`) on its bridge.
    fn rename_device<'a>(
        &'a self,
        protocol: Protocol,
        from: &'a str,
        to: &'a str,
    ) -> PublishFuture<'a, ()>;

    /// Removes a Device from its bridge and waits for the bridge's answer.
    fn remove_device<'a>(
        &'a self,
        protocol: Protocol,
        external_id: &'a str,
    ) -> PublishFuture<'a, ()>;

    /// Asks the Matter adapter to commission a Device; resolves on its ack.
    fn commission(&self, payload: JsonValue) -> PublishFuture<'_, JsonValue>;

    /// Asks the Matter adapter to abort an in-flight commission.
    fn cancel_commission(&self) -> PublishFuture<'_, JsonValue>;
}
