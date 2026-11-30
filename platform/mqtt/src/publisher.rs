//! [`CommandPublisher`] over the MQTT bridges: the domain's way to reach
//! the adapters.

use serde_json::Value as JsonValue;

use nemu_home::command_publisher::{CommandPublisher, PublishFuture};
use nemu_home::devices::Protocol;

use crate::connection::MqttHandle;

impl CommandPublisher for MqttHandle {
    fn publish_set<'a>(
        &'a self,
        protocol: Protocol,
        topic_id: &'a str,
        payload: &'a JsonValue,
        command_id: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(MqttHandle::publish_set(
            self, protocol, topic_id, payload, command_id,
        ))
    }

    fn permit_join(&self, seconds: u32) -> PublishFuture<'_, ()> {
        Box::pin(MqttHandle::permit_join(self, seconds))
    }

    fn rename_device<'a>(
        &'a self,
        protocol: Protocol,
        from: &'a str,
        to: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(MqttHandle::rename_device(self, protocol, from, to))
    }

    fn remove_device<'a>(
        &'a self,
        protocol: Protocol,
        external_id: &'a str,
    ) -> PublishFuture<'a, ()> {
        Box::pin(MqttHandle::remove_device(self, protocol, external_id))
    }

    fn commission(&self, payload: JsonValue) -> PublishFuture<'_, JsonValue> {
        Box::pin(MqttHandle::commission(self, payload))
    }

    fn cancel_commission(&self) -> PublishFuture<'_, JsonValue> {
        Box::pin(MqttHandle::cancel_commission(self))
    }
}
