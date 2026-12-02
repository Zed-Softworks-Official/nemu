use serde::Serialize;

use crate::audit;
use crate::caller::AuthenticatedClient;
use crate::error::{Error, Result};
use crate::members::{require_active_member, require_owner};
use crate::pairing::members::MembershipRefusal;
use crate::relay_crypto::local_link_answer::{AnswerPeer, SignedAnswer, sign_answer};
use crate::state::Home;
use crate::updater_control::{self, ForwardError, ReleaseStatus};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyUpdateResponse {
    pub(crate) started: bool,
}

/// Reads Release status for any active Owner or Member.
/// Home network and Relay both use this.
pub async fn read_release_status(
    state: &Home,
    auth: &AuthenticatedClient,
) -> Result<ReleaseStatus> {
    let member = require_active_member(state, auth).await?;
    updater_control::forward_release_status(&member.role, &member.status, state.updater.as_ref())
        .map_err(|error| match error {
            ForwardError::Refused => MembershipRefusal::Inactive.into(),
            other => forward_error(other),
        })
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

/// Forwards an Owner channel change to the Updater and records it in the Audit log.
/// Home network and Relay both use this. A Member is refused.
pub async fn switch_release_channel(
    state: &Home,
    auth: &AuthenticatedClient,
    channel: &str,
) -> Result<updater_control::SwitchChannelOutcome> {
    let member = require_owner(state, auth).await?;
    if channel != "stable" && channel != "canary" {
        return Err(Error::bad_request(
            "unknown_channel",
            "Release channel must be stable or canary",
        ));
    }
    audit::record(
        &state.db,
        updater_control::switch_channel_audit(auth.user_id.clone(), channel),
    )
    .await
    .map_err(Error::internal)?;
    updater_control::forward_switch_channel(
        &member.role,
        &member.status,
        channel,
        state.updater.as_ref(),
    )
    .map_err(forward_error)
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
    let updater = std::sync::Arc::clone(&state.updater);
    let (client, owned_offer) = (auth.access_client_id.to_string(), offer.to_owned());
    // A blocking socket call to the Updater, kept off the async workers.
    let link = tokio::task::spawn_blocking(move || updater.open_link(&client, &owned_offer))
        .await
        .map_err(|error| Error::internal(error.to_string()))?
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
