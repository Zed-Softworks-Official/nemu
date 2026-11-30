use axum::Json;
use axum::body::Bytes;
use axum::extract::State;
use serde::Deserialize;

use nemu_home::caller::AuthenticatedClient;
use nemu_home::updater_control::{ReleaseStatus, SwitchChannelOutcome};
use nemu_home::updates::{
    ApplyUpdateResponse, install_release, read_release_status, rollback_release,
    switch_release_channel,
};

use crate::error::ApiResult;
use crate::state::ApiState;
use nemu_home::Error;

pub(crate) async fn status(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
) -> ApiResult<Json<ReleaseStatus>> {
    Ok(Json(read_release_status(&state.home, &auth).await?))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApplyUpdateRequest {
    /// The Release the Owner confirmed.
    #[serde(default)]
    platform_version: Option<String>,
}

fn parse_confirmed_release(body: &[u8]) -> ApiResult<Option<String>> {
    if body.is_empty() {
        return Ok(None);
    }
    serde_json::from_slice::<ApplyUpdateRequest>(body)
        .map(|request| request.platform_version)
        .map_err(|_| {
            Error::bad_request("invalid_request", "The install request is not valid").into()
        })
}

pub(crate) async fn apply(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    // Clients that predate confirming a Release send no body.
    body: Bytes,
) -> ApiResult<Json<ApplyUpdateResponse>> {
    let confirmed = parse_confirmed_release(&body)?;
    Ok(Json(
        install_release(&state.home, &auth, confirmed.as_deref()).await?,
    ))
}

pub(crate) async fn rollback(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
) -> ApiResult<Json<ApplyUpdateResponse>> {
    Ok(Json(rollback_release(&state.home, &auth).await?))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SwitchChannelRequest {
    channel: String,
}

pub(crate) async fn switch_channel(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Json(body): Json<SwitchChannelRequest>,
) -> ApiResult<Json<SwitchChannelOutcome>> {
    Ok(Json(
        switch_release_channel(&state.home, &auth, &body.channel).await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_install_request_may_name_the_confirmed_release() {
        assert_eq!(parse_confirmed_release(b"").unwrap(), None);
        assert_eq!(parse_confirmed_release(b"{}").unwrap(), None);
        assert_eq!(
            parse_confirmed_release(br#"{"platformVersion":"0.4.10"}"#).unwrap(),
            Some("0.4.10".to_string())
        );
        // An unreadable confirmation must not install whatever is newest.
        assert!(parse_confirmed_release(br#"{"platformVersion":4}"#).is_err());
    }
}
