use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::IntoResponse;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::broadcast::error::RecvError;
use tracing::{debug, warn};
use uuid::Uuid;

use crate::service_log_tail::SocketTails;
use crate::state::ApiState;
use nemu_home::caller::AuthenticatedClient;
use nemu_home::capabilities::history_query::{self, HistoryQueryError};
use nemu_home::capabilities::home_meter::{self, DesignationClientError};
use nemu_home::commands::execute_set;
use nemu_home::events::{ClientWsMessage, DeviceEvent};
use nemu_home::members::require_active_member;
use nemu_home::pairing::approvals::AccessClientApproval;
use nemu_home::pairing::tombstones::access_client_status;
use nemu_home::relay_crypto::envelope::AccessClientStatus;
use nemu_home::service_log::ServiceLogRequest;

pub(crate) async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_socket(socket, state, auth))
}

async fn handle_socket(socket: WebSocket, state: ApiState, auth: AuthenticatedClient) {
    let (mut sender, mut receiver) = socket.split();
    let mut events = state.home.events.subscribe();
    let mut capability_events = state.home.capabilities.subscribe();
    let mut revocations = state.home.local_sessions.revocations();
    let mut approvals = state.home.approvals.subscribe();
    let access_client = auth.access_client_id;
    let mut watching_revocations = true;
    let mut tails = SocketTails::new();

    // Prompt client to refetch full device list.
    if let Ok(payload) = serde_json::to_string(&DeviceEvent::Resync)
        && sender.send(Message::Text(payload.into())).await.is_err()
    {
        return;
    }

    // Forward health snapshot.
    let health = DeviceEvent::Health {
        mqtt: state.home.health.mqtt(),
        zigbee: state.home.health.zigbee(),
        matter: state.home.health.matter(),
        db: true,
    };
    if let Ok(payload) = serde_json::to_string(&health)
        && sender.send(Message::Text(payload.into())).await.is_err()
    {
        return;
    }

    let snapshot = DeviceEvent::from_capability_snapshot(state.home.capabilities.snapshot());
    if let Ok(payload) = serde_json::to_string(&snapshot)
        && sender.send(Message::Text(payload.into())).await.is_err()
    {
        return;
    }

    loop {
        tokio::select! {
            message = tails.next() => {
                if let Err(e) = send_json(&mut sender, message).await {
                    debug!(error = %e, "ws Service log send failed");
                    break;
                }
            }
            event = events.recv() => {
                match event {
                    Ok(event) => {
                        match serde_json::to_string(&event) {
                            Ok(payload) => {
                                if sender.send(Message::Text(payload.into())).await.is_err() {
                                    break;
                                }
                            }
                            Err(e) => warn!(error = %e, "failed to serialize device event"),
                        }
                    }
                    Err(RecvError::Lagged(n)) => {
                        warn!(skipped = n, "ws consumer lagged; sending resync");
                        let payload = serde_json::to_string(&DeviceEvent::Resync)
                            .unwrap_or_else(|_| r#"{"type":"resync"}"#.to_string());
                        if sender.send(Message::Text(payload.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(RecvError::Closed) => break,
                }
            }
            change = capability_events.recv() => {
                match change {
                    Ok(change) => {
                        let event = DeviceEvent::from_capability_change(change);
                        match serde_json::to_string(&event) {
                            Ok(payload) => {
                                if sender.send(Message::Text(payload.into())).await.is_err() {
                                    break;
                                }
                            }
                            Err(e) => warn!(error = %e, "failed to serialize capability change"),
                        }
                    }
                    Err(RecvError::Lagged(skipped)) => {
                        debug!(skipped, "capability ws consumer lagged; sending snapshot");
                        let snapshot = DeviceEvent::from_capability_snapshot(
                            state.home.capabilities.snapshot(),
                        );
                        if let Ok(payload) = serde_json::to_string(&snapshot)
                            && sender.send(Message::Text(payload.into())).await.is_err() {
                                break;
                            }
                    }
                    Err(RecvError::Closed) => break,
                }
            }
            approval = approvals.recv() => {
                match approval {
                    Ok(approval) => {
                        if approval_visible(&state, &auth, &approval).await
                            && let Err(e) = send_json(
                                &mut sender,
                                serde_json::json!({
                                    "type": "accessClientApproval",
                                    "approval": approval,
                                }),
                            )
                            .await
                        {
                            debug!(error = %e, "ws approval send failed");
                            break;
                        }
                    }
                    // Missed events are still in the approval list.
                    Err(RecvError::Lagged(skipped)) => {
                        debug!(skipped, "ws approval consumer lagged");
                    }
                    Err(RecvError::Closed) => break,
                }
            }
            revoked = revocations.recv(), if watching_revocations => {
                // A revoked Access Client's socket closes with its sessions.
                let ended = match revoked {
                    Ok(id) => id == access_client,
                    Err(RecvError::Lagged(_)) => !matches!(
                        access_client_status(&state.home.db, &access_client.to_string()).await,
                        Ok(AccessClientStatus::Active { .. })
                    ),
                    Err(RecvError::Closed) => {
                        watching_revocations = false;
                        false
                    }
                };
                if ended {
                    let _ = sender.send(Message::Close(None)).await;
                    break;
                }
            }
            msg = receiver.next() => {
                if let Some(Ok(_)) = msg {
                    tails.touch();
                }
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        if let Err(e) =
                            handle_client_text(&state, &auth, &mut sender, &mut tails, &text).await
                        {
                            debug!(error = %e, "ws client message error");
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if sender.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(e)) => {
                        debug!(error = %e, "ws receive error");
                        break;
                    }
                }
            }
        }
    }
}

/// Approval events reach only eligible approvers: Owners, and the Access
/// Clients of the requesting Membership. The role is read per event.
async fn approval_visible(
    state: &ApiState,
    auth: &AuthenticatedClient,
    approval: &AccessClientApproval,
) -> bool {
    require_active_member(&state.home, auth)
        .await
        .is_ok_and(|member| approval.eligible(&member))
}

async fn handle_client_text(
    state: &ApiState,
    auth: &AuthenticatedClient,
    sender: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    tails: &mut SocketTails,
    text: &str,
) -> Result<(), String> {
    let msg: ClientWsMessage =
        serde_json::from_str(text).map_err(|e| format!("invalid client message: {e}"))?;

    match msg {
        ClientWsMessage::Command {
            request_id,
            device_id,
            payload,
        } => {
            let result = match Uuid::parse_str(&device_id) {
                Ok(id) => execute_set(&state.home, &request_id, id, payload).await,
                Err(_) => Err(nemu_home::commands::CommandError::DeviceNotFound),
            };

            let event = match result {
                Ok(outcome) => DeviceEvent::CommandResult {
                    request_id,
                    ok: true,
                    outcome: Some(outcome.as_str().to_string()),
                    error: None,
                },
                Err(err) => DeviceEvent::CommandResult {
                    request_id,
                    ok: false,
                    outcome: None,
                    error: Some(err.to_error_body()),
                },
            };

            let payload = serde_json::to_string(&event).map_err(|e| e.to_string())?;
            sender
                .send(Message::Text(payload.into()))
                .await
                .map_err(|e| e.to_string())?;
        }
        ClientWsMessage::RequestCapabilitySnapshot => {
            let snapshot =
                DeviceEvent::from_capability_snapshot(state.home.capabilities.snapshot());
            let payload = serde_json::to_string(&snapshot).map_err(|e| e.to_string())?;
            sender
                .send(Message::Text(payload.into()))
                .await
                .map_err(|e| e.to_string())?;
        }
        ClientWsMessage::HistoryQuery { request_id, query } => {
            let payload = match history_query::query_for_client(&state.home, auth, query).await {
                Ok(outcome) => {
                    let mut body = serde_json::to_value(&outcome).map_err(|e| e.to_string())?;
                    body["requestId"] = serde_json::json!(request_id);
                    body
                }
                Err(error) => history_query_error(&request_id, &error),
            };
            let text = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
            sender
                .send(Message::Text(text.into()))
                .await
                .map_err(|e| e.to_string())?;
        }
        ClientWsMessage::GetHomeMeterDesignation { request_id } => {
            let payload = match home_meter::read_designation_for_client(&state.home, auth).await {
                Ok(designation) => designation_body(&request_id, designation),
                Err(error) => designation_error(&request_id, &error),
            };
            send_json(sender, payload).await?;
        }
        ClientWsMessage::DesignateHomeMeter {
            request_id,
            selection,
        } => {
            let payload = match home_meter::designate_for_client(&state.home, auth, selection).await
            {
                Ok(designation) => designation_body(&request_id, Some(designation)),
                Err(error) => designation_error(&request_id, &error),
            };
            send_json(sender, payload).await?;
        }
        ClientWsMessage::ExportHistoryBackup { request_id } => {
            let payload =
                match nemu_home::capabilities::history_backup::export_for_client(&state.home, auth)
                    .await
                {
                    Ok(archive) => serde_json::json!({
                        "type": "historyBackup",
                        "requestId": request_id,
                        "archive": archive,
                    }),
                    Err(error) => history_backup_error(&request_id, &error),
                };
            send_json(sender, payload).await?;
        }
        ClientWsMessage::ImportHistoryBackup {
            request_id,
            archive,
        } => {
            let payload = match nemu_home::capabilities::history_backup::import_for_client(
                &state.home,
                auth,
                &archive,
            )
            .await
            {
                Ok(()) => serde_json::json!({
                    "type": "historyBackupRestored",
                    "requestId": request_id,
                }),
                Err(error) => history_backup_error(&request_id, &error),
            };
            send_json(sender, payload).await?;
        }
        ClientWsMessage::TailServiceLog {
            request_id,
            service,
            since,
        } => {
            let request = ServiceLogRequest { service, since };
            if let Some(reply) = tails.start(&state.home, auth, request_id, request) {
                send_json(sender, reply).await?;
            }
        }
        ClientWsMessage::EndServiceLogTail { request_id } => {
            if let Some(reply) = tails.end(&request_id) {
                send_json(sender, reply).await?;
            }
        }
    }

    Ok(())
}

fn history_query_error(request_id: &str, error: &HistoryQueryError) -> serde_json::Value {
    serde_json::json!({
        "type": "commandResult",
        "requestId": request_id,
        "ok": false,
        "error": { "code": error.code(), "message": error.message() }
    })
}

fn designation_body(
    request_id: &str,
    designation: Option<nemu_home::capabilities::home_meter::DesignationPeriod>,
) -> serde_json::Value {
    serde_json::json!({
        "type": "homeMeterDesignation",
        "requestId": request_id,
        "designation": designation,
    })
}

fn history_backup_error(
    request_id: &str,
    error: &nemu_home::capabilities::history_backup::BackupClientError,
) -> serde_json::Value {
    serde_json::json!({
        "type": "commandResult",
        "requestId": request_id,
        "ok": false,
        "error": { "code": error.code(), "message": error.message() }
    })
}

fn designation_error(request_id: &str, error: &DesignationClientError) -> serde_json::Value {
    serde_json::json!({
        "type": "commandResult",
        "requestId": request_id,
        "ok": false,
        "error": { "code": error.code(), "message": error.message() }
    })
}

async fn send_json(
    sender: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    payload: serde_json::Value,
) -> Result<(), String> {
    let text = serde_json::to_string(&payload).map_err(|error| error.to_string())?;
    sender
        .send(Message::Text(text.into()))
        .await
        .map_err(|error| error.to_string())
}
