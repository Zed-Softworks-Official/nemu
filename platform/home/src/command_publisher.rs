
use std::future::Future;
use std::pin::Pin;

use serde_json::Value as JsonValue;

use crate::devices::Protocol;

pub type PublishFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

pub trait CommandPublisher: Send + Sync {
    fn publish_set<'a>(
        &'a self,
        protocol: Protocol,
        topic_id: &'a str,
        payload: &'a JsonValue,
        command_id: &'a str,
    ) -> PublishFuture<'a, ()>;

    fn permit_join(&self, seconds: u32) -> PublishFuture<'_, ()>;

    fn rename_device<'a>(
        &'a self,
        protocol: Protocol,
        from: &'a str,
        to: &'a str,
    ) -> PublishFuture<'a, ()>;

    fn remove_device<'a>(
        &'a self,
        protocol: Protocol,
        external_id: &'a str,
    ) -> PublishFuture<'a, ()>;

    fn commission(&self, payload: JsonValue) -> PublishFuture<'_, JsonValue>;

    fn cancel_commission(&self) -> PublishFuture<'_, JsonValue>;
}
