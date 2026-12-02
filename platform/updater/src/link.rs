//! The Updater link (ADR-0044): a browser's WebRTC data channel to the
//! Updater on UDP 6369, host candidates only, that keeps showing the Update
//! step while Core is down. Offers reach it only through the control socket,
//! which only Core can open; Core vouches for the answer in its own signed
//! response. The link serves only the 6369 status body: each
//! `{"type":"status","read":n}` message is answered with it and the same
//! `read`, so a browser never takes a late answer for a later read.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use nemu_local_link::{ClientKey, Endpoint, EndpointConfig, Link};
use serde::{Deserialize, Serialize};

use crate::lan_status::{LAN_STATUS_PORT, LanStatus, lan_status};

const ANSWER_TIMEOUT: Duration = Duration::from_secs(10);

/// The Updater's answer to a browser's offer, which Core signs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkAnswer {
    pub answer: String,
    pub fingerprint: String,
}

/// Every link shares UDP 6369, on every interface.
pub fn endpoint_config() -> EndpointConfig {
    EndpointConfig {
        bind: vec![
            SocketAddr::from(([0, 0, 0, 0], LAN_STATUS_PORT)),
            SocketAddr::from(([0u16; 8], LAN_STATUS_PORT)),
        ],
        ..EndpointConfig::default()
    }
}

/// The link endpoint, run on its own runtime thread.
pub struct UpdaterLinks {
    runtime: tokio::runtime::Handle,
    endpoint: Arc<Endpoint>,
    controller_dir: PathBuf,
}

impl UpdaterLinks {
    pub fn start(controller_dir: &Path, config: EndpointConfig) -> std::io::Result<Self> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let handle = runtime.handle().clone();
        std::thread::Builder::new()
            .name("updater-links".into())
            .spawn(move || runtime.block_on(std::future::pending::<()>()))?;
        Ok(Self {
            runtime: handle,
            endpoint: Arc::new(Endpoint::new(config)),
            controller_dir: controller_dir.to_path_buf(),
        })
    }

    /// Answers `offer` for Access Client `client` and serves the link it opens.
    pub fn answer(&self, client: &str, offer: &str) -> Result<LinkAnswer, String> {
        let (reply, answered) = std::sync::mpsc::channel();
        let endpoint = Arc::clone(&self.endpoint);
        let controller_dir = self.controller_dir.clone();
        let client = ClientKey::new(client);
        let offer = offer.to_string();
        self.runtime.spawn(async move {
            let answer = match endpoint.accept(client, &offer).await {
                Ok((answer, link)) => {
                    tokio::spawn(serve(link, controller_dir));
                    Ok(LinkAnswer {
                        answer: answer.sdp,
                        fingerprint: answer.fingerprint,
                    })
                }
                Err(error) => Err(error.to_string()),
            };
            let _ = reply.send(answer);
        });
        answered
            .recv_timeout(ANSWER_TIMEOUT)
            .map_err(|_| "the Updater link endpoint did not answer".to_string())?
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Inbound {
    Status { read: u64 },
}

#[derive(Serialize)]
struct StatusReply {
    read: u64,
    #[serde(flatten)]
    status: LanStatus,
}

async fn serve(mut link: Link, controller_dir: PathBuf) {
    while let Some(message) = link.recv().await {
        let Ok(Inbound::Status { read }) = serde_json::from_slice(&message) else {
            continue;
        };
        let reply = StatusReply {
            read,
            status: lan_status(&controller_dir),
        };
        let Ok(body) = serde_json::to_vec(&reply) else {
            continue;
        };
        if link.send(&body).await.is_err() {
            return;
        }
    }
}
