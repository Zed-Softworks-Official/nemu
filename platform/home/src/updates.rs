use std::sync::Arc;

use serde::Serialize;

use crate::audit;
use crate::caller::AuthenticatedClient;
use crate::error::{Error, Result};
use crate::members::{require_active_member, require_owner};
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

/// Reads Release status for any active Owner or Member, and brings the
/// Canary Convex registration in line with it.
/// Home network and Relay both use this.
pub async fn read_release_status(
    state: &Home,
    auth: &AuthenticatedClient,
) -> Result<ReleaseStatus> {
    let member = require_active_member(state, auth).await?;
    let status = ask_updater(state, move |updater| {
        updater_control::forward_release_status(&member.role, &member.status, updater)
    })
    .await?
    .map_err(read_error)?;
    Ok(followed(state, status).await)
}

/// Reads the Release status the Updater knows without the channel manifest,
/// for any active Owner or Member, and brings the Canary Convex registration
/// in line with it. Home network and Relay both use this.
pub async fn read_local_release_status(
    state: &Home,
    auth: &AuthenticatedClient,
) -> Result<LocalReleaseStatus> {
    let member = require_active_member(state, auth).await?;
    let status = ask_updater(state, move |updater| {
        updater_control::forward_local_release_status(&member.role, &member.status, updater)
    })
    .await?
    .map_err(read_error)?;
    Ok(followed(state, status).await.into())
}

/// The Updater reports the Canary Convex its channel names, which can change
/// without a switch through Core: a restore, an installer run, or a manifest
/// naming a new one. A Canary status naming none yet changes nothing.
async fn followed(state: &Home, status: ReleaseStatus) -> ReleaseStatus {
    let reported = match (status.channel.as_str(), &status.canary_convex_site_url) {
        ("stable", _) => Some(None),
        (_, Some(site_url)) => Some(Some(site_url.clone())),
        (_, None) => None,
    };
    if let Some(reported) = reported {
        state.canary_convex.follow(reported).await;
    }
    status
}

fn read_error(error: ForwardError) -> Error {
    match error {
        ForwardError::Refused => MembershipRefusal::Inactive.into(),
        other => forward_error(other),
    }
}

/// Forwards an Owner install to the Updater and records it in the Audit log.
/// Home network and Relay both use this. A Member is refused. With
/// `confirmed`, nothing starts unless the channel still serves that Release.
pub async fn install_release(
    state: &Home,
    auth: &AuthenticatedClient,
    confirmed: Option<&str>,
) -> Result<ApplyUpdateResponse> {
    let member = require_owner(state, auth).await?;
    updater_control::check_confirmed_release(
        &member.role,
        &member.status,
        confirmed,
        state.updater.as_ref(),
    )
    .map_err(forward_error)?;
    audit::record(
        &state.db,
        updater_control::install_audit(auth.user_id.clone(), confirmed),
    )
    .await
    .map_err(Error::internal)?;
    updater_control::forward_install(
        &member.role,
        &member.status,
        confirmed,
        state.updater.as_ref(),
    )
    .map_err(forward_error)?;
    Ok(ApplyUpdateResponse { started: true })
}

/// Forwards an Owner rollback to the Updater and records it in the Audit log.
/// Home network and Relay both use this. A Member is refused. There is no
/// second confirmation step.
pub async fn rollback_release(
    state: &Home,
    auth: &AuthenticatedClient,
) -> Result<ApplyUpdateResponse> {
    let member = require_owner(state, auth).await?;
    audit::record(
        &state.db,
        updater_control::rollback_audit(auth.user_id.clone()),
    )
    .await
    .map_err(Error::internal)?;
    updater_control::forward_rollback(&member.role, &member.status, state.updater.as_ref())
        .map_err(forward_error)?;
    Ok(ApplyUpdateResponse { started: true })
}

/// Switches the Release channel for an Owner and, once the Updater has
/// switched, records it in the Audit log. A refused switch records nothing.
/// Home network and Relay both use this. A Member is refused.
///
/// The Canary Convex registration follows the channel (ADR-0045). A switch
/// from Stable to Canary registers with the Canary Convex and publishes
/// every projection there before the Updater is asked, and is refused,
/// leaving the Home on Stable, when that fails. A switch to Stable leaves it
/// after the Updater switches. When the Updater answers with an error, the
/// Home leaves only if the Updater then reports Stable: it may have refused
/// a Home already on Canary, or switched without its answer arriving. The
/// reply comes once all of this is done.
pub async fn switch_release_channel(
    state: &Home,
    auth: &AuthenticatedClient,
    channel: &str,
) -> Result<updater_control::SwitchChannelOutcome> {
    let member = require_owner(state, auth).await?;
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
        updater_control::switch_channel_audit(auth.user_id.clone(), channel.as_str()),
    )
    .await
    .map_err(Error::internal)?;
    Ok(outcome)
}

/// The Release channel the Updater reports now, read without the manifest.
async fn current_channel(state: &Home) -> Result<std::result::Result<String, ForwardError>> {
    ask_updater(state, |updater| {
        updater
            .status_check()
            .map(|status| status.channel)
            .map_err(ForwardError::Unavailable)
    })
    .await
}

/// Registers with the Canary Convex the Canary manifest names.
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

/// Opens a browser's Updater link (ADR-0044) for any active Owner or Member.
/// The Updater answers the offer, and Core signs that answer with the
/// Controller identity key, which vouches for it: the browser trusts the
/// Updater's link only because Core signed it.
pub async fn open_updater_link(
    state: &Home,
    auth: &AuthenticatedClient,
    offer: &str,
) -> Result<SignedAnswer> {
    require_active_member(state, auth).await?;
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

/// Runs `call` against the Updater on a blocking thread. Updater calls are
/// blocking socket calls, and some wait on a manifest fetch, so they stay
/// off the async workers.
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
