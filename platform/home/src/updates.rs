use std::sync::Arc;

use serde::Serialize;

use crate::audit;
use crate::caller::AuthenticatedClient;
use crate::error::{Error, Result};
use crate::members::{require_active_member, require_owner};
use crate::os_update;
use crate::pairing::members::MembershipRefusal;
use crate::relay_crypto::local_link_answer::{AnswerPeer, SignedAnswer, sign_answer};
use crate::state::Home;
use crate::updater_control::{
    self, ForwardError, LocalReleaseStatus, ReleaseChannel, ReleaseStatus, UpdaterControl,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyUpdateResponse {
    pub(crate) started: bool,
}

pub async fn read_release_status(
    state: &Home,
    auth: &AuthenticatedClient,
) -> Result<ReleaseStatus> {
    let member = require_active_member(auth)?;
    let status = ask_updater(state, move |updater| {
        updater_control::forward_release_status(&member.role, &member.status, updater)
    })
    .await?
    .map_err(read_error)?;
    Ok(followed(state, status).await)
}

pub async fn read_local_release_status(
    state: &Home,
    auth: &AuthenticatedClient,
) -> Result<LocalReleaseStatus> {
    let member = require_active_member(auth)?;
    let status = ask_updater(state, move |updater| {
        updater_control::forward_local_release_status(&member.role, &member.status, updater)
    })
    .await?
    .map_err(read_error)?;
    Ok(followed(state, status).await.into())
}

async fn followed(state: &Home, status: ReleaseStatus) -> ReleaseStatus {
    state.canary_convex.follow(Ok(&status)).await;
    status
}

fn read_error(error: ForwardError) -> Error {
    match error {
        ForwardError::Refused => MembershipRefusal::Inactive.into(),
        other => forward_error(other),
    }
}

pub async fn install_release(
    state: &Home,
    auth: &AuthenticatedClient,
    confirmed: Option<&str>,
) -> Result<ApplyUpdateResponse> {
    let member = require_owner(auth)?;
    let (checked, owned) = (member.clone(), confirmed.map(str::to_owned));
    ask_updater(state, move |updater| {
        updater_control::check_confirmed_release(
            &checked.role,
            &checked.status,
            owned.as_deref(),
            updater,
        )
    })
    .await?
    .map_err(forward_error)?;
    audit::record(
        &state.db,
        updater_control::install_audit(auth.user_id(), confirmed),
    )
    .await
    .map_err(Error::internal)?;
    let owned = confirmed.map(str::to_owned);
    ask_updater(state, move |updater| {
        updater_control::forward_install(&member.role, &member.status, owned.as_deref(), updater)
    })
    .await?
    .map_err(forward_error)?;
    Ok(ApplyUpdateResponse { started: true })
}

pub async fn install_os_release(
    state: &Home,
    auth: &AuthenticatedClient,
) -> Result<ApplyUpdateResponse> {
    require_owner(auth)?;
    audit::record(&state.db, os_update::install_audit(auth.user_id()))
        .await
        .map_err(Error::internal)?;
    ask_updater(state, |updater| updater.install_os_release()).await??;
    Ok(ApplyUpdateResponse { started: true })
}

pub async fn rollback_release(
    state: &Home,
    auth: &AuthenticatedClient,
) -> Result<ApplyUpdateResponse> {
    let member = require_owner(auth)?;
    audit::record(&state.db, updater_control::rollback_audit(auth.user_id()))
        .await
        .map_err(Error::internal)?;
    ask_updater(state, move |updater| {
        updater_control::forward_rollback(&member.role, &member.status, updater)
    })
    .await?
    .map_err(forward_error)?;
    Ok(ApplyUpdateResponse { started: true })
}

pub async fn switch_release_channel(
    state: &Home,
    auth: &AuthenticatedClient,
    channel: &str,
) -> Result<updater_control::SwitchChannelOutcome> {
    let member = require_owner(auth)?;
    let Some(channel) = ReleaseChannel::parse(channel) else {
        return Err(Error::bad_request(
            "unknown_channel",
            "Release channel must be stable or canary",
        ));
    };
    let to_canary = channel == ReleaseChannel::Canary;
    let canary_convex = &state.canary_convex;
    let _switching = canary_convex.switching().await;
    let before = current_channel(state).await?.map_err(forward_error)?;
    if to_canary && before != "canary" {
        join_canary_convex(state).await?;
    }
    let switched = ask_updater(state, move |updater| {
        updater_control::forward_switch_channel(
            &member.role,
            &member.status,
            channel.as_str(),
            updater,
        )
    })
    .await?;
    let on_canary = match &switched {
        Ok(_) => to_canary,
        Err(_) => current_channel(state).await?.unwrap_or(before) == "canary",
    };
    if !on_canary {
        canary_convex.leave().await;
    }
    let outcome = switched.map_err(forward_error)?;
    audit::record(
        &state.db,
        updater_control::switch_channel_audit(auth.user_id(), channel.as_str()),
    )
    .await
    .map_err(Error::internal)?;
    Ok(outcome)
}

async fn current_channel(state: &Home) -> Result<std::result::Result<String, ForwardError>> {
    ask_updater(state, |updater| {
        updater
            .status_check()
            .map(|status| status.channel)
            .map_err(ForwardError::Unavailable)
    })
    .await
}

async fn join_canary_convex(state: &Home) -> Result<()> {
    let site_url = ask_updater(state, |updater| {
        updater.canary_convex_site_url(ReleaseChannel::Canary)
    })
    .await?
    .map_err(|message| forward_error(ForwardError::Unavailable(message)))?
    .ok_or_else(|| {
        canary_registration_failed(
            "The Canary channel names no Canary cloud service, so the Home stays on Stable.",
        )
    })?;
    state
        .canary_convex
        .join(&site_url)
        .await
        .map_err(|error| {
            tracing::warn!(%error, "registering with the Canary Convex failed");
            canary_registration_failed(
                "The Home couldn’t register with the Canary cloud service, so it stays on Stable. Try again later.",
            )
        })
}

fn canary_registration_failed(message: &str) -> Error {
    Error::service_unavailable("canary_registration_failed", message)
}

pub async fn open_updater_link(
    state: &Home,
    auth: &AuthenticatedClient,
    offer: &str,
) -> Result<SignedAnswer> {
    require_active_member(auth)?;
    let (client, owned_offer) = (auth.access_client_id.to_string(), offer.to_owned());
    let link = ask_updater(state, move |updater| {
        updater.open_link(&client, &owned_offer)
    })
    .await?
    .map_err(|message| Error::service_unavailable("updater_unavailable", message))?;
    let identity = &state.identity;
    Ok(sign_answer(
        &identity.keypair.signing_key,
        AnswerPeer::Updater,
        &identity.controller_id,
        offer,
        &link.answer,
        &link.fingerprint,
    ))
}

async fn ask_updater<T: Send + 'static>(
    state: &Home,
    call: impl FnOnce(&dyn UpdaterControl) -> T + Send + 'static,
) -> Result<T> {
    let updater = Arc::clone(&state.updater);
    tokio::task::spawn_blocking(move || call(updater.as_ref()))
        .await
        .map_err(|error| Error::internal(error.to_string()))
}

fn forward_error(error: ForwardError) -> Error {
    match error {
        ForwardError::Refused => {
            Error::forbidden("owner_required", "Only the home owner can do that")
        }
        ForwardError::ReleaseChanged => Error::conflict(
            "release_changed",
            "A different Release is available now. Check it before installing.",
        ),
        ForwardError::Unavailable(message) => {
            Error::service_unavailable("updater_unavailable", message)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_changed_release_is_a_conflict() {
        let error = forward_error(ForwardError::ReleaseChanged);
        assert_eq!(error.kind, crate::error::ErrorKind::Conflict);
        assert_eq!(error.code, "release_changed");
    }
}
