use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use chrono::Utc;
use rumqttc::{AsyncClient, Event, Incoming, MqttOptions, QoS, Transport};
use serde_json::{Value as JsonValue, json};
use tokio::sync::{Mutex, oneshot};
use tracing::{debug, error, info, warn};
use uuid::Uuid;

use crate::config::{BridgeConfig, MqttConfig};
use nemu_home::capabilities::{
    AdapterCapabilityManifest, AdapterObservationReport, DeviceIdentity, UnavailableReason,
    registration_message,
};
use nemu_home::devices::{Device, Protocol, device_protocol, device_topic_id};
use nemu_home::events::{DeviceEvent, InterviewStatus};
use nemu_home::identity::{read_setting, write_setting};

const ZIGBEE_METER_JOURNAL: &str = "zigbee_meter_journal";
use crate::bridge_devices::parse_devices_payload;
use crate::meters::{ZigbeeJournal, translate_zigbee};
use crate::z2m::{
    self, IncomingTopic, bridge_response_wakes_request, commission_cancel_topic, commission_topic,
    get_state_payload, get_topic, health_check_topic, matter_online_needs_probe,
    parse_availability, parse_bridge_event, parse_bridge_response, parse_bridge_state, parse_topic,
    permit_join_payload, permit_join_topic, remove_payload, remove_topic, rename_payload,
    rename_topic, set_topic, zigbee_remove_needs_force,
};
use nemu_home::Home;

#[derive(Clone)]
struct MqttState {
    home: Home,
    mqtt: MqttHandle,
}

impl std::ops::Deref for MqttState {
    type Target = Home;

    fn deref(&self) -> &Home {
        &self.home
    }
}

const STATE_REFRESH_GAP: Duration = Duration::from_millis(75);
const BRIDGE_RESPONSE_TIMEOUT: Duration = Duration::from_secs(15);
const MATTER_HEALTH_TIMEOUT: Duration = Duration::from_secs(2);

type PendingResponse = oneshot::Sender<Result<JsonValue, String>>;

fn set_body(protocol: Protocol, payload: &JsonValue, command_id: &str) -> JsonValue {
    let mut body = payload.clone();
    if protocol == Protocol::Matter
        && let Some(object) = body.as_object_mut()
    {
        object.insert("transaction".into(), json!(command_id));
    }
    body
}

#[derive(Clone)]
pub struct MqttHandle {
    client: AsyncClient,
    bridges: Arc<Vec<BridgeConfig>>,
    pending_responses: Arc<Mutex<HashMap<String, PendingResponse>>>,
    refreshing_state: Arc<AtomicBool>,
}

impl MqttHandle {
    pub fn base_topic(&self, protocol: Protocol) -> Result<&str, String> {
        self.bridges
            .iter()
            .find(|bridge| bridge.protocol == protocol)
            .map(|bridge| bridge.base_topic.as_str())
            .ok_or_else(|| format!("{protocol} bridge is not configured"))
    }

    pub fn bridge_for_topic(&self, topic: &str) -> Option<&BridgeConfig> {
        self.bridges.iter().find(|bridge| {
            topic == bridge.base_topic
                || topic
                    .strip_prefix(bridge.base_topic.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
        })
    }

    pub async fn publish_set(
        &self,
        protocol: Protocol,
        topic_id: &str,
        payload: &JsonValue,
        command_id: &str,
    ) -> Result<(), String> {
        let topic = set_topic(self.base_topic(protocol)?, topic_id);
        let body = set_body(protocol, payload, command_id).to_string();
        self.client
            .publish(topic, QoS::AtLeastOnce, false, body)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn publish_retained(&self, topic: String, payload: String) -> Result<(), String> {
        self.client
            .publish(topic, QoS::AtLeastOnce, true, payload)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn permit_join(&self, seconds: u32) -> Result<(), String> {
        let topic = permit_join_topic(self.base_topic(Protocol::Zigbee)?);
        let body = permit_join_payload(seconds);
        self.client
            .publish(topic, QoS::AtLeastOnce, false, body)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn rename_device(
        &self,
        protocol: Protocol,
        from: &str,
        to: &str,
    ) -> Result<(), String> {
        let topic = rename_topic(self.base_topic(protocol)?);
        let body = rename_payload(from, to);
        self.client
            .publish(topic, QoS::AtLeastOnce, false, body)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn remove_device(&self, protocol: Protocol, external_id: &str) -> Result<(), String> {
        if protocol == Protocol::Matter {
            self.ensure_matter_running().await?;
        }
        let topic = remove_topic(self.base_topic(protocol)?);
        match self.request_remove(&topic, external_id, false).await {
            Ok(()) => Ok(()),
            Err(error) if protocol == Protocol::Zigbee && zigbee_remove_needs_force(&error) => self
                .request_remove(&topic, external_id, true)
                .await
                .map_err(|error| Self::map_remove_error(protocol, error)),
            Err(error) => Err(Self::map_remove_error(protocol, error)),
        }
    }

    async fn request_remove(
        &self,
        topic: &str,
        external_id: &str,
        force: bool,
    ) -> Result<(), String> {
        let transaction = Uuid::new_v4().to_string();
        let body = remove_payload(external_id, &transaction, force);
        self.request_with_transaction(
            topic.to_string(),
            body,
            transaction,
            BRIDGE_RESPONSE_TIMEOUT,
        )
        .await
        .map(|_| ())
    }

    fn map_remove_error(protocol: Protocol, error: String) -> String {
        match protocol {
            Protocol::Zigbee if error == TIMEOUT_MARKER => {
                "device removal timed out; wake the device and try again".into()
            }
            Protocol::Matter if error == TIMEOUT_MARKER => {
                "unpairing timed out; check that the Matter service is running".into()
            }
            _ => error,
        }
    }

    async fn ensure_matter_running(&self) -> Result<(), String> {
        let topic = health_check_topic(self.base_topic(Protocol::Matter)?);
        let transaction = Uuid::new_v4().to_string();
        let body = json!({ "transaction": transaction }).to_string();
        self.request_with_transaction(topic, body, transaction, MATTER_HEALTH_TIMEOUT)
            .await
            .map(|_| ())
            .map_err(|error| {
                if error == TIMEOUT_MARKER {
                    "the Matter service is not running".into()
                } else {
                    error
                }
            })
    }

    pub async fn commission(&self, payload: JsonValue) -> Result<JsonValue, String> {
        let topic = commission_topic(self.base_topic(Protocol::Matter)?);
        let transaction = Uuid::new_v4().to_string();
        let mut body = payload;
        body["transaction"] = JsonValue::String(transaction.clone());
        self.request_with_transaction(
            topic,
            body.to_string(),
            transaction,
            BRIDGE_RESPONSE_TIMEOUT,
        )
        .await
        .map_err(|error| {
            if error == TIMEOUT_MARKER {
                "the Matter service did not respond; check that it is running".into()
            } else {
                error
            }
        })
    }

    pub async fn cancel_commission(&self) -> Result<JsonValue, String> {
        let topic = match self.base_topic(Protocol::Matter) {
            Ok(base) => commission_cancel_topic(base),
            Err(_) => return Ok(json!({ "status": "ok" })),
        };
        let transaction = Uuid::new_v4().to_string();
        let body = json!({ "transaction": transaction }).to_string();
        self.request_with_transaction(topic, body, transaction, BRIDGE_RESPONSE_TIMEOUT)
            .await
            .map_err(|error| {
                if error == TIMEOUT_MARKER {
                    "the Matter service did not respond; check that it is running".into()
                } else {
                    error
                }
            })
    }

    async fn request_with_transaction(
        &self,
        topic: String,
        body: String,
        transaction: String,
        timeout: Duration,
    ) -> Result<JsonValue, String> {
        let (sender, receiver) = oneshot::channel();
        self.pending_responses
            .lock()
            .await
            .insert(transaction.clone(), sender);

        if let Err(error) = self
            .client
            .publish(topic, QoS::AtLeastOnce, false, body)
            .await
        {
            self.pending_responses.lock().await.remove(&transaction);
            return Err(error.to_string());
        }

        match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("bridge response channel closed".into()),
            Err(_) => {
                self.pending_responses.lock().await.remove(&transaction);
                Err(TIMEOUT_MARKER.into())
            }
        }
    }

    async fn resolve_bridge_response(&self, payload: &str) -> Result<(), String> {
        let response = parse_bridge_response(payload).map_err(|error| error.to_string())?;
        let Some(transaction) = response.transaction else {
            return Ok(());
        };
        let Some(sender) = self.pending_responses.lock().await.remove(&transaction) else {
            return Ok(());
        };

        let result = if response.status == "ok" {
            Ok(response.data)
        } else {
            Err(response
                .error
                .unwrap_or_else(|| "the bridge rejected the request".into()))
        };
        let _ = sender.send(result);
        Ok(())
    }

    pub async fn request_bridge_health(&self) -> Result<(), String> {
        let topic = health_check_topic(self.base_topic(Protocol::Zigbee)?);
        self.client
            .publish(topic, QoS::AtLeastOnce, false, "{}")
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn publish_get(&self, protocol: Protocol, topic_id: &str) -> Result<(), String> {
        let topic = get_topic(self.base_topic(protocol)?, topic_id);
        self.client
            .publish(topic, QoS::AtLeastOnce, false, get_state_payload())
            .await
            .map_err(|e| e.to_string())
    }

    pub fn spawn_state_refresh(&self, targets: Vec<(Protocol, String)>) {
        if targets.is_empty() {
            return;
        }
        if self.refreshing_state.swap(true, Ordering::SeqCst) {
            return;
        }

        let handle = self.clone();
        tokio::spawn(async move {
            for (protocol, topic_id) in targets {
                if let Err(error) = handle.publish_get(protocol, &topic_id).await {
                    debug!(%protocol, topic_id = %topic_id, %error, "failed to refresh device state");
                }
                tokio::time::sleep(STATE_REFRESH_GAP).await;
            }
            handle.refreshing_state.store(false, Ordering::SeqCst);
        });
    }

    async fn subscribe_all(&self) -> Result<(), String> {
        for bridge in self.bridges.iter() {
            let topic = format!("{}/#", bridge.base_topic);
            self.client
                .subscribe(topic, QoS::AtLeastOnce)
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

const TIMEOUT_MARKER: &str = "__bridge_response_timeout__";

pub fn create_client(config: &MqttConfig) -> (MqttHandle, rumqttc::EventLoop) {
    let mut opts = MqttOptions::new(config.client_id.clone(), config.host.clone(), config.port);
    opts.set_keep_alive(Duration::from_secs(30));
    opts.set_clean_session(true);
    opts.set_max_packet_size(10 * 1024 * 1024, 1024 * 1024);
    opts.set_transport(Transport::tcp());
    if let Some(credentials) = &config.credentials {
        opts.set_credentials(&credentials.username, &credentials.password);
    }

    let (client, eventloop) = AsyncClient::new(opts, 64);
    let handle = MqttHandle {
        client,
        bridges: Arc::new(config.bridges.clone()),
        pending_responses: Arc::new(Mutex::new(HashMap::new())),
        refreshing_state: Arc::new(AtomicBool::new(false)),
    };
    (handle, eventloop)
}

#[derive(Debug, Default)]
struct BridgeOnlineFlags {
    zigbee: bool,
    matter: bool,
}

impl BridgeOnlineFlags {
    fn get(&self, protocol: Protocol) -> bool {
        match protocol {
            Protocol::Zigbee => self.zigbee,
            Protocol::Matter => self.matter,
        }
    }

    fn set(&mut self, protocol: Protocol, online: bool) {
        match protocol {
            Protocol::Zigbee => self.zigbee = online,
            Protocol::Matter => self.matter = online,
        }
    }
}

async fn confirm_matter_bridge(state: &MqttState) {
    match state.mqtt.ensure_matter_running().await {
        Ok(()) => {
            if !state.health.matter() {
                state.health.set_bridge(Protocol::Matter, true);
            }
        }
        Err(error) => {
            warn!(%error, "matter bridge did not answer health check");
            if state.health.matter() {
                state.health.set_bridge(Protocol::Matter, false);
                state.capabilities.mark_protocol_unavailable(
                    Protocol::Matter.as_str(),
                    UnavailableReason::AdapterDisconnected,
                    Utc::now(),
                );
            }
        }
    }
}

pub fn spawn_mqtt_loop(home: Home, mqtt: MqttHandle, mut eventloop: rumqttc::EventLoop) {
    let state = MqttState { home, mqtt };
    tokio::spawn(async move {
        let mut backoff_ms: u64 = 500;
        let zigbee_journal = match read_setting(&state.db, ZIGBEE_METER_JOURNAL).await {
            Ok(Some(raw)) => ZigbeeJournal::parse(&raw),
            Ok(None) => ZigbeeJournal::default(),
            Err(error) => {
                warn!(error = %error, "zigbee meter journal unavailable");
                ZigbeeJournal::default()
            }
        };
        let mut loop_state = LoopState {
            zigbee_journal,
            ..LoopState::default()
        };

        loop {
            match eventloop.poll().await {
                Ok(Event::Incoming(Incoming::ConnAck(_))) => {
                    info!("mqtt connected");
                    state.health.set_mqtt(true);
                    backoff_ms = 500;

                    if let Err(e) = state.mqtt.subscribe_all().await {
                        error!(error = %e, "failed to subscribe to bridge topics");
                    } else if let Err(e) = state.mqtt.request_bridge_health().await {
                        warn!(error = %e, "failed to ping zigbee2mqtt health");
                    }
                }
                Ok(Event::Incoming(Incoming::Publish(publish))) => {
                    let topic = publish.topic.clone();
                    let payload = String::from_utf8_lossy(&publish.payload).to_string();
                    if let Err(e) =
                        handle_publish(&state, &topic, &payload, publish.retain, &mut loop_state)
                            .await
                    {
                        if state
                            .mqtt
                            .bridge_for_topic(&topic)
                            .is_some_and(|bridge| bridge.protocol == Protocol::Matter)
                        {
                            warn!(topic = %topic, error = %e, "mqtt message handling error");
                        } else {
                            debug!(topic = %topic, error = %e, "mqtt message handling error");
                        }
                    }
                }
                Ok(Event::Incoming(Incoming::Disconnect)) => {
                    warn!("mqtt broker disconnected");
                    state.health.set_mqtt(false);
                    state
                        .capabilities
                        .mark_all_unavailable(UnavailableReason::AdapterDisconnected, Utc::now());
                }
                Ok(_) => {}
                Err(e) => {
                    error!(error = %e, "mqtt event loop error; reconnecting");
                    state.health.set_mqtt(false);
                    state.health.set_bridge(Protocol::Zigbee, false);
                    state.health.set_bridge(Protocol::Matter, false);
                    state
                        .capabilities
                        .mark_all_unavailable(UnavailableReason::AdapterDisconnected, Utc::now());
                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    backoff_ms = (backoff_ms.saturating_mul(2)).min(30_000);
                }
            }
        }
    });
}

async fn resolve_topic_device(
    state: &MqttState,
    protocol: Protocol,
    segment: &str,
) -> Option<Device> {
    match protocol {
        Protocol::Zigbee => state.registry.get_by_name(protocol, segment).await,
        Protocol::Matter => state.registry.get_by_external(protocol, segment).await,
    }
}

#[derive(Default)]
struct LoopState {
    was_online: BridgeOnlineFlags,
    zigbee_journal: ZigbeeJournal,
    adapter_manifests: HashMap<String, AdapterCapabilityManifest>,
    adapter_reports: HashMap<String, AdapterObservationReport>,
}

async fn handle_publish(
    state: &MqttState,
    topic: &str,
    payload: &str,
    retained: bool,
    loop_state: &mut LoopState,
) -> Result<(), String> {
    let LoopState {
        was_online,
        zigbee_journal,
        adapter_manifests,
        adapter_reports,
    } = loop_state;
    let Some(bridge) = state.mqtt.bridge_for_topic(topic).cloned() else {
        return Ok(());
    };
    let protocol = bridge.protocol;

    match parse_topic(&bridge.base_topic, topic) {
        IncomingTopic::BridgeState => {
            let online = parse_bridge_state(payload).map_err(|e| e.to_string())?;
            if protocol == Protocol::Matter && matter_online_needs_probe(retained, online) {
                let state = state.clone();
                tokio::spawn(async move {
                    confirm_matter_bridge(&state).await;
                });
                return Ok(());
            }
            let previously = was_online.get(protocol);
            state.health.set_bridge(protocol, online);
            was_online.set(protocol, online);

            if !online {
                state.capabilities.mark_protocol_unavailable(
                    protocol.as_str(),
                    UnavailableReason::AdapterDisconnected,
                    Utc::now(),
                );
            }

            if online && !previously {
                info!(%protocol, "bridge came online; waiting for retained bridge/devices");
                if protocol == Protocol::Zigbee {
                    let _ = state.mqtt.request_bridge_health().await;
                }
            }
            Ok(())
        }
        IncomingTopic::BridgeDevices => {
            let descriptors = parse_devices_payload(payload).map_err(|e| e.to_string())?;
            info!(
                %protocol,
                count = descriptors.len(),
                "syncing device registry from bridge/devices"
            );
            state
                .registry
                .sync_from_bridge(state, protocol, &descriptors)
                .await?;
            let stale: Vec<(Protocol, String)> = state
                .registry
                .list()
                .await
                .into_iter()
                .filter(|device| device_protocol(device) == protocol)
                .filter(|device| state.state_cache.get_state(device.id).is_none())
                .map(|device| {
                    (
                        device_protocol(&device),
                        device_topic_id(&device).to_string(),
                    )
                })
                .collect();
            state.mqtt.spawn_state_refresh(stale);
            Ok(())
        }
        IncomingTopic::BridgeEvent => handle_bridge_event(state, protocol, payload).await,
        IncomingTopic::BridgeCommissioning => {
            let progress =
                nemu_home::commissioning_progress::parse_commissioning_progress(payload)?;
            state.health.adding.matter_progress(&progress);
            state.emit(DeviceEvent::CommissioningStep(progress));
            Ok(())
        }
        IncomingTopic::DeviceState { friendly_name } => {
            handle_device_state(
                state,
                protocol,
                &friendly_name,
                payload,
                retained,
                zigbee_journal,
            )
            .await
        }
        IncomingTopic::DeviceCapabilities { friendly_name } => {
            handle_capability_manifest(
                state,
                protocol,
                &friendly_name,
                payload,
                adapter_manifests,
                adapter_reports,
            )
            .await
        }
        IncomingTopic::DeviceObservations { friendly_name } => {
            handle_capability_observations(
                state,
                protocol,
                &friendly_name,
                payload,
                adapter_manifests,
                adapter_reports,
            )
            .await
        }
        IncomingTopic::DeviceAvailability { friendly_name } => {
            let online = parse_availability(payload).map_err(|e| e.to_string())?;
            if let Some(device) = resolve_topic_device(state, protocol, &friendly_name).await {
                state.state_cache.set_online(device.id, online);
                if online {
                    state.registry.touch_last_seen(&state.db, device.id).await;
                    nemu_home::commands::resume_pending(state, &device).await;
                } else {
                    let capability_device = DeviceIdentity {
                        protocol: protocol.as_str().into(),
                        external_id: device.external_id.clone(),
                    };
                    state.capabilities.mark_device_unavailable(
                        &capability_device,
                        UnavailableReason::Explicit,
                        Utc::now(),
                    );
                }
            }
            Ok(())
        }
        IncomingTopic::BridgeResponse { endpoint } => {
            if bridge_response_wakes_request(&endpoint) {
                state.mqtt.resolve_bridge_response(payload).await
            } else {
                Ok(())
            }
        }
        IncomingTopic::Ignored => Ok(()),
    }
}

async fn handle_bridge_event(
    state: &MqttState,
    protocol: Protocol,
    payload: &str,
) -> Result<(), String> {
    let event = parse_bridge_event(payload).map_err(|e| e.to_string())?;

    if let Some((external_id, status)) = z2m::interview_status(&event.event_type, &event.data)
        && external_id != "commissioning"
        && matches!(
            status,
            InterviewStatus::Successful | InterviewStatus::Started
        )
    {
        let joined = crate::bridge_devices::joined_device(&event.data, &external_id);

        match state
            .registry
            .upsert_from_join(
                state,
                protocol,
                &external_id,
                joined.friendly_name,
                joined.device_type,
                joined.model,
            )
            .await
        {
            Ok(_) => {
                info!(
                    %protocol,
                    external_id = %external_id,
                    "device joined"
                );
            }
            Err(error) => {
                warn!(
                    %protocol,
                    external_id = %external_id,
                    error = %error,
                    "failed to upsert joined device"
                );
            }
        }
    }

    if protocol == Protocol::Zigbee
        && event.event_type == "device_interview"
        && let Some((external_id, status)) = z2m::interview_status(&event.event_type, &event.data)
    {
        state.health.adding.zigbee_interview(&external_id, &status);
    }

    if event.event_type == "command_failed"
        && let (Some(external_id), Some(command_id)) = (
            event.data.get("ieee_address").and_then(|v| v.as_str()),
            event.data.get("transaction").and_then(|v| v.as_str()),
        )
        && let Some(device) = resolve_topic_device(state, protocol, external_id).await
    {
        nemu_home::commands::fail_device_command(state, device.id, command_id).await;
    }

    if event.event_type == "device_leave" {
        let external_id = event
            .data
            .get("ieee_address")
            .or_else(|| event.data.pointer("/device/ieee_address"))
            .and_then(|v| v.as_str());
        if let Some(external_id) = external_id
            && let Err(error) = state.registry.mark_left(state, protocol, external_id).await
        {
            warn!(%protocol, %external_id, %error, "failed to remove Device that left");
        }
    }

    Ok(())
}

async fn handle_device_state(
    state: &MqttState,
    protocol: Protocol,
    topic_segment: &str,
    payload: &str,
    retained: bool,
    zigbee_journal: &mut ZigbeeJournal,
) -> Result<(), String> {
    let value: JsonValue =
        serde_json::from_str(payload).map_err(|e| format!("invalid device state json: {e}"))?;

    let Some(device) = resolve_topic_device(state, protocol, topic_segment).await else {
        debug!(
            %protocol,
            topic_segment,
            "state for unknown device; waiting for registry sync"
        );
        return Ok(());
    };

    nemu_home::devices::record_state(
        state,
        &device,
        without_meter_report(value.clone()),
        retained,
    )
    .await;

    if protocol == Protocol::Zigbee {
        let received_at = Utc::now();
        let external_id = device.external_id.clone();
        let previous = zigbee_journal.cursor(&external_id).cloned();
        let assigned = zigbee_journal.assigned(&external_id);
        if let Some(meter) = translate_zigbee(
            &external_id,
            &value,
            previous.as_ref(),
            received_at,
            retained,
            &assigned,
        ) {
            match nemu_home::capabilities::admit_adapter(
                state,
                meter.manifest,
                meter.report,
                received_at,
            )
            .await
            {
                Ok(admission) => {
                    zigbee_journal.remember_ids(&external_id, &admission.registered);
                }
                Err(error) => {
                    warn!(
                        external_id = %external_id,
                        error = %error,
                        "zigbee meter admission failed"
                    );
                }
            }
            zigbee_journal.remember_cursor(&external_id, meter.cursor);
            if let Err(error) =
                write_setting(&state.db, ZIGBEE_METER_JOURNAL, &zigbee_journal.export()).await
            {
                warn!(error = %error, "failed to persist zigbee meter journal");
            }
        }
    }
    Ok(())
}

async fn handle_capability_manifest(
    state: &MqttState,
    protocol: Protocol,
    topic_segment: &str,
    payload: &str,
    adapter_manifests: &mut HashMap<String, AdapterCapabilityManifest>,
    adapter_reports: &mut HashMap<String, AdapterObservationReport>,
) -> Result<(), String> {
    let Some(device) = resolve_topic_device(state, protocol, topic_segment).await else {
        return Ok(());
    };
    let key = format!("{}:{}", protocol.as_str(), device.external_id);
    if payload.trim().is_empty() {
        adapter_manifests.remove(&key);
        adapter_reports.remove(&key);
        let identity = DeviceIdentity {
            protocol: protocol.as_str().into(),
            external_id: device.external_id,
        };
        if let Err(error) =
            nemu_home::capabilities::tombstone_device(state, &identity, Utc::now()).await
        {
            warn!(error = %error, "failed to tombstone cleared Capability manifest");
        }
        return Ok(());
    }

    let manifest: AdapterCapabilityManifest = serde_json::from_str(payload)
        .map_err(|error| format!("invalid Capability manifest: {error}"))?;
    if manifest.device.external_id != device.external_id
        || manifest.device.protocol != protocol.as_str()
    {
        return Err("Capability manifest device does not match the topic".into());
    }
    if !should_publish_capability_ids(adapter_manifests.get(&key), &manifest) {
        return Ok(());
    }
    let received_at = Utc::now();
    let registered =
        nemu_home::capabilities::register_adapter_manifest(state, manifest.clone(), received_at)
            .await
            .map_err(|error| error.to_string())?;
    let message = registration_message(&manifest.device, &registered);
    let topic = format!(
        "{}/{topic_segment}/capability-ids",
        state.mqtt.base_topic(protocol)?
    );
    if let Err(error) = state
        .mqtt
        .publish_retained(topic, message.to_string())
        .await
    {
        warn!(error = %error, "failed to publish Capability IDs");
    }
    adapter_manifests.insert(key.clone(), manifest.clone());
    if let Some(report) = adapter_reports.get(&key).cloned()
        && let Err(error) =
            state
                .capabilities
                .ingest_registered_report(&manifest.device, &report, received_at)
    {
        warn!(error = %error, "failed to ingest queued Capability observations");
    }
    Ok(())
}

async fn handle_capability_observations(
    state: &MqttState,
    protocol: Protocol,
    topic_segment: &str,
    payload: &str,
    adapter_manifests: &mut HashMap<String, AdapterCapabilityManifest>,
    adapter_reports: &mut HashMap<String, AdapterObservationReport>,
) -> Result<(), String> {
    if payload.trim().is_empty() {
        return Ok(());
    }
    let Some(device) = resolve_topic_device(state, protocol, topic_segment).await else {
        return Ok(());
    };
    let report: AdapterObservationReport = serde_json::from_str(payload)
        .map_err(|error| format!("invalid Capability observations: {error}"))?;
    let identity = DeviceIdentity {
        protocol: protocol.as_str().into(),
        external_id: device.external_id.clone(),
    };
    let key = format!("{}:{}", protocol.as_str(), device.external_id);
    adapter_reports.insert(key.clone(), report.clone());
    if adapter_manifests.contains_key(&key)
        && let Err(error) =
            state
                .capabilities
                .ingest_registered_report(&identity, &report, Utc::now())
    {
        warn!(error = %error, "failed to ingest Capability observations");
    }
    Ok(())
}

fn should_publish_capability_ids(
    cached: Option<&AdapterCapabilityManifest>,
    next: &AdapterCapabilityManifest,
) -> bool {
    cached != Some(next)
}

fn without_meter_report(mut value: JsonValue) -> JsonValue {
    strip_meter_fields(&mut value);
    value
}

fn strip_meter_fields(value: &mut JsonValue) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    for key in ["power", "energy", "voltage", "current"] {
        object.remove(key);
    }
    if let Some(outlets) = object.get_mut("outlets").and_then(JsonValue::as_array_mut) {
        for outlet in outlets {
            strip_meter_fields(outlet);
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{should_publish_capability_ids, without_meter_report};
    use nemu_home::capabilities::AdapterCapabilityManifest;

    #[tokio::test]
    async fn a_client_logs_in_with_its_own_credentials_and_only_then() {
        let config = |credentials| crate::MqttConfig {
            host: "127.0.0.1".into(),
            port: 1883,
            client_id: "nemu-core".into(),
            credentials,
            bridges: Vec::new(),
        };

        let (_, eventloop) = super::create_client(&config(crate::MqttCredentials::from_values(
            Some("nemu-core".into()),
            Some("s3cret".into()),
        )));
        let login = eventloop.mqtt_options.credentials().expect("a login");
        assert_eq!(
            (login.username.as_str(), login.password.as_str()),
            ("nemu-core", "s3cret")
        );

        let (_, eventloop) = super::create_client(&config(None));
        assert!(eventloop.mqtt_options.credentials().is_none());
    }

    #[tokio::test]
    async fn the_home_is_commissioning_while_an_adapter_adds_a_device() {
        let bridges = [
            (super::Protocol::Zigbee, "zigbee2mqtt"),
            (super::Protocol::Matter, "matter"),
        ]
        .map(|(protocol, base_topic)| crate::BridgeConfig {
            protocol,
            base_topic: base_topic.into(),
        });
        let (mqtt, _eventloop) = super::create_client(&crate::MqttConfig {
            host: "127.0.0.1".into(),
            port: 1,
            client_id: "commissioning-test".into(),
            credentials: None,
            bridges: bridges.into(),
        });
        let pool = nemu_home::test_support::unreachable_pool();
        let home = nemu_home::test_support::home(pool, "nemu_00000000a11ce5ee");
        let state = super::MqttState { home, mqtt };
        let mut loop_state = super::LoopState::default();
        let interview = |status: &str| {
            json!({
                "type": "device_interview",
                "data": { "ieee_address": "0xa1", "friendly_name": "0xa1", "status": status },
            })
        };
        let step = |status: &str| json!({ "status": status, "step": "connecting" });

        for (topic, payload, commissioning) in [
            ("zigbee2mqtt/bridge/event", interview("started"), true),
            ("zigbee2mqtt/bridge/event", interview("successful"), false),
            ("zigbee2mqtt/bridge/event", interview("started"), true),
            ("zigbee2mqtt/bridge/event", interview("failed"), false),
            ("matter/bridge/commissioning", step("active"), true),
            (
                "matter/bridge/commissioning",
                json!({ "status": "completed" }),
                false,
            ),
        ] {
            let text = payload.to_string();
            super::handle_publish(&state, topic, &text, false, &mut loop_state)
                .await
                .unwrap();
            assert_eq!(state.health.adding.any(), commissioning, "{text}");
        }
    }

    #[test]
    fn only_the_matter_adapter_is_sent_the_command_id() {
        let payload = json!({ "state": "ON" });
        assert_eq!(
            super::set_body(super::Protocol::Matter, &payload, "cmd-1"),
            json!({ "state": "ON", "transaction": "cmd-1" })
        );
        assert_eq!(
            super::set_body(super::Protocol::Zigbee, &payload, "cmd-1"),
            payload
        );
    }

    #[test]
    fn unchanged_capability_manifest_is_not_published_again() {
        let manifest = AdapterCapabilityManifest {
            schema_version: 1,
            supported_observation_envelope_versions: vec![1],
            device: nemu_home::capabilities::DeviceIdentity {
                protocol: "matter".into(),
                external_id: "2".into(),
            },
            capabilities: Vec::new(),
        };
        assert!(should_publish_capability_ids(None, &manifest));
        assert!(!should_publish_capability_ids(Some(&manifest), &manifest));
    }

    #[test]
    fn device_state_report_omits_meter_readings() {
        let published = without_meter_report(json!({
            "state": "ON",
            "brightness": 100,
            "power": 42.5,
            "voltage": 120.0,
            "current": 0.3,
            "energy": 15.0,
            "outlets": [{ "id": "1", "state": "ON", "power": 4.0, "energy": 1.0 }]
        }));
        assert_eq!(
            published,
            json!({
                "state": "ON",
                "brightness": 100,
                "outlets": [{ "id": "1", "state": "ON" }]
            })
        );
    }

    mod home_meter {
        use std::collections::HashMap;

        use serde_json::{Value, json};
        use uuid::Uuid;

        use nemu_home::caller::AuthenticatedClient;
        use nemu_home::capabilities::home_meter::{
            designate_for_client, read_designation_for_client,
        };
        use nemu_home::pairing::members::insert_member;
        use nemu_home::test_support;

        use super::super::{MqttState, Protocol, create_client, handle_capability_manifest};
        use crate::{BridgeConfig, MqttConfig};

        struct Meter {
            state: MqttState,
            owner: AuthenticatedClient,
            external_id: String,
            power: Uuid,
            manifests: HashMap<String, nemu_home::capabilities::AdapterCapabilityManifest>,
            reports: HashMap<String, nemu_home::capabilities::AdapterObservationReport>,
        }

        impl Meter {
            async fn designated() -> Self {
                let pool = test_support::test_pool();
                test_support::clear_memberships(&pool).await;
                let external_id = format!("meter-{}", Uuid::new_v4().simple());
                let power = Uuid::new_v4();
                test_support::execute_sql(
                    &pool,
                    format!(
                        "DELETE FROM home_meter_designation_periods;
                         INSERT INTO capability_identities (
                             id, protocol, device_external_id, component_path, kind,
                             physical_scope_kind, physical_scope_component_id
                         ) VALUES ('{power}', 'matter', '{external_id}', '{{}}', 'power', 'device', '');"
                    ),
                )
                .await;
                let home = test_support::home(pool.clone(), "nemu_00000000a11ce5ee");
                home.registry
                    .upsert_from_join(&home, Protocol::Matter, &external_id, "Meter", None, None)
                    .await
                    .unwrap();
                let member = insert_member(
                    &pool,
                    Some("user_owner"),
                    "user_owner@example.com",
                    None,
                    "owner",
                    "active",
                    None,
                )
                .await
                .unwrap();
                let owner = AuthenticatedClient {
                    access_client_id: Uuid::new_v4(),
                    label: "phone".into(),
                    member,
                };
                let (mqtt, _eventloop) = create_client(&MqttConfig {
                    host: "127.0.0.1".into(),
                    port: 1,
                    client_id: "home-meter-test".into(),
                    credentials: None,
                    bridges: vec![BridgeConfig {
                        protocol: Protocol::Matter,
                        base_topic: "matter".into(),
                    }],
                });
                designate_for_client(
                    &home,
                    &owner,
                    serde_json::from_value(json!({ "powerCapabilityId": power })).unwrap(),
                )
                .await
                .unwrap();
                Self {
                    state: MqttState { home, mqtt },
                    owner,
                    external_id,
                    power,
                    manifests: HashMap::new(),
                    reports: HashMap::new(),
                }
            }

            async fn designation(&self) -> Value {
                let read = read_designation_for_client(&self.state, &self.owner)
                    .await
                    .unwrap();
                serde_json::to_value(read).unwrap()["powerCapabilityId"].clone()
            }

            async fn receive(&mut self, payload: &str) {
                handle_capability_manifest(
                    &self.state,
                    Protocol::Matter,
                    &self.external_id.clone(),
                    payload,
                    &mut self.manifests,
                    &mut self.reports,
                )
                .await
                .unwrap();
            }

            fn manifest(&self) -> String {
                let device = json!({ "protocol": "matter", "externalId": self.external_id });
                json!({
                    "schemaVersion": 1,
                    "supportedObservationEnvelopeVersions": [],
                    "device": device,
                    "capabilities": [{
                        "identity": {
                            "device": device,
                            "componentPath": [],
                            "kind": "power",
                            "physicalScope": { "kind": "device" },
                        },
                        "unit": "W",
                        "directionality": "bidirectional",
                        "constraintRevisions": [{
                            "revisionId": "matter-electrical-v1",
                            "declaredAt": "2026-01-01T00:00:00Z",
                            "effectiveAt": "2026-01-01T00:00:00Z",
                            "bounds": { "minimum": -1_000_000, "maximum": 1_000_000 },
                            "resolution": 1,
                            "scale": 3,
                            "freshnessMs": 90_000,
                            "historyAdmission": { "intervalMs": 60_000, "maximumObservations": 60 },
                        }],
                    }],
                })
                .to_string()
            }
        }

        #[tokio::test]
        #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
        async fn a_cleared_capability_manifest_clears_the_home_meter_designation_read() {
            let _home = test_support::HOME_TABLES.lock().await;
            let mut meter = Meter::designated().await;
            assert_eq!(meter.designation().await, json!(meter.power));

            meter.receive("").await;

            assert_eq!(meter.designation().await, Value::Null);
        }

        #[tokio::test]
        #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
        async fn a_returning_capability_manifest_restores_the_home_meter_designation_read() {
            let _home = test_support::HOME_TABLES.lock().await;
            let mut meter = Meter::designated().await;
            meter.receive("").await;
            assert_eq!(meter.designation().await, Value::Null);

            let manifest = meter.manifest();
            meter.receive(&manifest).await;

            assert_eq!(meter.designation().await, json!(meter.power));
        }

        #[tokio::test]
        #[ignore = "requires the isolated PostgreSQL database created by the verification script"]
        async fn a_meter_report_that_brings_its_manifest_back_restores_the_designation_read() {
            let _home = test_support::HOME_TABLES.lock().await;
            let mut meter = Meter::designated().await;
            meter.receive("").await;
            assert_eq!(meter.designation().await, Value::Null);

            let mut manifest: Value = serde_json::from_str(&meter.manifest()).unwrap();
            manifest["supportedObservationEnvelopeVersions"] = json!([1]);
            let identity = manifest["capabilities"][0]["identity"].clone();
            let report = json!({
                "schemaVersion": 1,
                "observationId": format!("obs-{}", Uuid::new_v4().simple()),
                "observedAt": chrono::Utc::now(),
                "timeTrust": "trustworthy",
                "observations": [{
                    "identity": identity,
                    "reading": { "status": "value", "value": {
                        "value": 1_000,
                        "scale": 3,
                        "constraintRevisionId": "matter-electrical-v1",
                    } },
                }],
            });
            nemu_home::capabilities::admit_adapter(
                &meter.state,
                serde_json::from_value(manifest).unwrap(),
                serde_json::from_value(report).unwrap(),
                chrono::Utc::now(),
            )
            .await
            .unwrap();

            assert_eq!(meter.designation().await, json!(meter.power));
        }
    }
}
