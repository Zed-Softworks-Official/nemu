//! Cloud backup's link to Convex (ADR-0050, NEM-462), over the Controller
//! session: the `/backups/*` HTTP actions. Convex never receives a key;
//! these calls carry only an opt-in, an upload's storage reference and its
//! creation time, size, Release and Backup key generation.

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde_json::{Value as JsonValue, json};
use tokio::sync::mpsc;

use nemu_home::cloud_backups::{
    CloudBackupLink, CloudError, CloudStatus, Download, RecordedUpload,
};

use crate::registration::ControllerSessions;

type Pending<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// How many downloaded pieces wait for the restore to take them.
const DOWNLOAD_AHEAD: usize = 64;

pub struct ConvexCloudBackups {
    site_url: String,
    sessions: Arc<ControllerSessions>,
}

impl ConvexCloudBackups {
    pub fn new(site_url: &str, sessions: Arc<ControllerSessions>) -> Self {
        Self {
            site_url: site_url.trim_end_matches('/').to_string(),
            sessions,
        }
    }

    async fn call<T: DeserializeOwned>(
        &self,
        path: &str,
        body: JsonValue,
    ) -> Result<T, CloudError> {
        let response = self
            .sessions
            .post(&format!("{}{path}", self.site_url), &body)
            .await
            .map_err(CloudError::Unavailable)?;
        let status = response.status();
        if status.is_success() {
            return response
                .json()
                .await
                .map_err(|e| CloudError::Unavailable(format!("{path}: unreadable answer: {e}")));
        }
        Err(refusal(status, response.json::<JsonValue>().await.ok()))
    }
}

/// Convex refuses with a bare code.
fn refusal(status: reqwest::StatusCode, body: Option<JsonValue>) -> CloudError {
    let code = body
        .as_ref()
        .and_then(|body| body.get("error"))
        .and_then(JsonValue::as_str)
        .unwrap_or_default()
        .to_string();
    match code.as_str() {
        "not_entitled" => CloudError::NotEntitled,
        "not_opted_in" => CloudError::NotOptedIn,
        _ if status.is_server_error() || status == reqwest::StatusCode::UNAUTHORIZED => {
            CloudError::Unavailable(format!("Convex answered {status} {code}"))
        }
        _ if code.is_empty() => CloudError::Refused(status.to_string()),
        _ => CloudError::Refused(code),
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadUrl {
    upload_url: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdentityEpoch {
    identity_epoch: Option<u64>,
}

impl CloudBackupLink for ConvexCloudBackups {
    fn set_opt_in(&self, on: bool) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async move {
            self.call::<JsonValue>("/backups/opt-in", json!({ "on": on }))
                .await
                .map(|_| ())
        })
    }

    fn status(&self) -> Pending<'_, Result<CloudStatus, CloudError>> {
        Box::pin(self.call("/backups/status", json!({})))
    }

    fn upload_url(&self) -> Pending<'_, Result<String, CloudError>> {
        Box::pin(async move {
            self.call::<UploadUrl>("/backups/upload-url", json!({}))
                .await
                .map(|reply| reply.upload_url)
        })
    }

    fn record(&self, upload: RecordedUpload) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async move {
            let body = serde_json::to_value(&upload)
                .map_err(|e| CloudError::Unavailable(e.to_string()))?;
            self.call::<JsonValue>("/backups/record", body)
                .await
                .map(|_| ())
        })
    }

    fn delete_older_generations(&self, generation: u32) -> Pending<'_, Result<(), CloudError>> {
        Box::pin(async move {
            self.call::<JsonValue>(
                "/backups/delete-older-generations",
                json!({ "keyGeneration": generation }),
            )
            .await
            .map(|_| ())
        })
    }

    fn identity_epoch<'a>(
        &'a self,
        controller_id: &'a str,
    ) -> Pending<'a, Result<Option<u64>, CloudError>> {
        Box::pin(async move {
            self.call::<IdentityEpoch>(
                "/backups/identity-epoch",
                json!({ "controllerId": controller_id }),
            )
            .await
            .map(|reply| reply.identity_epoch)
        })
    }

    fn download<'a>(&'a self, url: &'a str) -> Pending<'a, Result<Download, CloudError>> {
        Box::pin(async move {
            // Only grants on this Controller's own Convex: the session goes
            // nowhere else.
            if !url.starts_with(&format!("{}/backups/download?", self.site_url)) {
                return Err(CloudError::Refused("not_a_download_grant".into()));
            }
            let mut response = self
                .sessions
                .download(url)
                .await
                .map_err(CloudError::Unavailable)?;
            let status = response.status();
            if !status.is_success() {
                return Err(refusal(status, response.json::<JsonValue>().await.ok()));
            }
            let (send, download) = mpsc::channel(DOWNLOAD_AHEAD);
            tokio::spawn(async move {
                loop {
                    let piece = match response.chunk().await {
                        Ok(Some(bytes)) => Ok(bytes.to_vec()),
                        Ok(None) => return,
                        Err(error) => Err(error.to_string()),
                    };
                    let broke = piece.is_err();
                    if send.send(piece).await.is_err() || broke {
                        return;
                    }
                }
            });
            Ok(download)
        })
    }
}
