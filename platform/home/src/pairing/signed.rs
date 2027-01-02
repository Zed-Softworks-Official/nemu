use crate::error::ErrorKind;
use diesel::Connection;
use uuid::Uuid;

use crate::account_proof::{AccountIdentity, AccountProofRefusal};
use crate::error::{Error, Result};
use crate::members::{PairingAuthority, PairingError, resolve_pairing_authority_on};
use crate::pairing::exchange::{
    AccessClientBinding, PairedAccessClient, bind_access_client_on, grant_for, run_not_found,
    tombstoned_keys,
};
use crate::pairing::recovery_key;
use crate::pairing::tombstones::keys_tombstoned;
use crate::relay_crypto::local_pairing::{
    self, PairRequestRejection, PairingStart, SealedPairRequest, SignedPairingStart,
};
use crate::relay_crypto::recovery_key::{RecoveryKey, seal_for_first_owner};
use crate::state::Home;

#[derive(Debug)]
pub struct PairOutcome {
    pub paired: PairedAccessClient,
    pub recovery_key: Option<Vec<u8>>,
}

fn controller_start<'a>(
    state: &'a Home,
    run_id: &'a str,
    nonce: &'a [u8; local_pairing::NONCE_LEN],
    signing_key: &'a [u8; 32],
) -> PairingStart<'a> {
    PairingStart {
        run_id,
        controller_id: &state.identity.controller_id,
        nonce,
        signing_key,
        encryption_key: &state.identity.encryption_key.public_key,
    }
}

pub fn start(state: &Home) -> SignedPairingStart {
    let (run_id, nonce) = state.pairing_runs.insert_signed();
    let run_id = run_id.to_string();
    let signing_key = state
        .identity
        .keypair
        .signing_key
        .verifying_key()
        .to_bytes();
    local_pairing::sign_start(
        &state.identity.keypair.signing_key,
        &controller_start(state, &run_id, &nonce, &signing_key),
    )
}

fn rejected(rejection: PairRequestRejection) -> Error {
    match rejection {
        PairRequestRejection::BadSignature => Error::new(
            ErrorKind::Unauthorized,
            "invalid_pair_proof",
            "The Access Client's signature over this pairing run did not verify",
        ),
        PairRequestRejection::WeakKey => Error::bad_request(
            "invalid_access_client_keys",
            "The Access Client's public keys are not usable",
        ),
        other => Error::bad_request(
            "invalid_pair_request",
            format!("The sealed pair request was refused ({other})"),
        ),
    }
}

fn account_refused(refusal: AccountProofRefusal) -> Error {
    match refusal {
        AccountProofRefusal::JwksUnavailable => account_proof_unavailable(),
        other => Error::new(
            ErrorKind::Unauthorized,
            "invalid_account_proof",
            format!("The Account's pairing token was refused ({other}). Sign in again."),
        ),
    }
}

fn account_proof_unavailable() -> Error {
    Error::service_unavailable(
        "account_proof_unavailable",
        "This Controller can't verify Accounts right now. Pairing needs internet access.",
    )
}

pub(crate) async fn verify_account(state: &Home, token: &str) -> Result<AccountIdentity> {
    let verifier = state
        .account_verifier
        .as_ref()
        .ok_or_else(account_proof_unavailable)?;
    verifier.verify(token).await.map_err(account_refused)
}

pub async fn pair(state: &Home, run_id: Uuid, sealed: &SealedPairRequest) -> Result<PairOutcome> {
    let nonce = state
        .pairing_runs
        .take_signed(run_id)
        .ok_or_else(run_not_found)?;
    let run_id = run_id.to_string();
    let signing_key = state
        .identity
        .keypair
        .signing_key
        .verifying_key()
        .to_bytes();
    let (request, reply_key) = local_pairing::open_keeping_reply_key(
        sealed,
        &controller_start(state, &run_id, &nonce, &signing_key),
        &state.identity.encryption_key.secret_key,
    )
    .map_err(rejected)?;

    if keys_tombstoned(&state.db, request.signing_key, request.encryption_key)
        .await
        .map_err(Error::internal)?
    {
        return Err(tombstoned_keys());
    }
    let label = request.label.trim();
    if label.is_empty() {
        return Err(Error::bad_request("invalid_label", "label is required"));
    }

    let account = verify_account(state, &request.pairing_token).await?;
    authorize_and_bind(
        state,
        account,
        AccessClientBinding {
            label: label.to_string(),
            signing_key: request.signing_key,
            encryption_key: request.encryption_key,
        },
        &reply_key,
    )
    .await
}

struct Bound {
    membership_id: Uuid,
    access_client_id: Uuid,
    recovery_key: Option<RecoveryKey>,
}

pub async fn authorize_and_bind(
    state: &Home,
    account: AccountIdentity,
    binding: AccessClientBinding,
    reply_key: &[u8; 32],
) -> Result<PairOutcome> {
    let conn = state
        .db
        .get()
        .await
        .map_err(|error| Error::internal(format!("db pool error: {error}")))?;
    let bound = {
        let binding = binding.clone();
        let controller_id = state.identity.controller_id.clone();
        let system = std::sync::Arc::clone(&state.system);
        conn.interact(move |conn| {
            conn.transaction(|conn| -> Result<Bound, PairingError> {
                let (member, method) =
                    match resolve_pairing_authority_on(conn, &account, system.host_time())? {
                        PairingAuthority::FirstOwnerClaim(owner) => (owner, "first_owner_claim"),
                        PairingAuthority::InvitationAccepted(member) => (member, "invitation"),
                        PairingAuthority::Owner(owner) => (owner, "owner"),
                        PairingAuthority::Member(member) => (member, "member"),
                    };
                let access_client_id =
                    bind_access_client_on(conn, &member, &binding, &serde_json::json!(method))?;
                let recovery_key = if method == "first_owner_claim" {
                    Some(recovery_key::create_on(conn, &controller_id).map_err(Error::internal)?)
                } else {
                    None
                };
                Ok(Bound {
                    membership_id: member.id,
                    access_client_id,
                    recovery_key,
                })
            })
        })
        .await
        .map_err(|error| Error::internal(format!("db interact error: {error}")))?
        .map_err(Error::from)?
    };
    crate::members::memberships_changed(state).await;
    let Bound {
        membership_id,
        access_client_id,
        recovery_key,
    } = bound;
    Ok(PairOutcome {
        recovery_key: recovery_key.map(|key| {
            seal_for_first_owner(
                reply_key,
                &state.identity.controller_id,
                &access_client_id.to_string(),
                &key,
            )
        }),
        paired: grant_for(state, access_client_id, membership_id, &binding),
    })
}

pub fn restore_key_from_run(
    state: &Home,
    run_id: Uuid,
    sealed: Option<&local_pairing::SealedRestoreKey>,
) -> Result<Option<crate::backup_key::SuppliedBackupKey>> {
    use crate::backup_key::SuppliedBackupKey;
    use crate::relay_crypto::local_pairing::RestoreKeyPayload;
    let nonce = state
        .pairing_runs
        .take_signed(run_id)
        .ok_or_else(run_not_found)?;
    let Some(sealed) = sealed else {
        return Ok(None);
    };
    let run_id = run_id.to_string();
    let signing_key = state
        .identity
        .keypair
        .signing_key
        .verifying_key()
        .to_bytes();
    let key = local_pairing::open_restore_key(
        sealed,
        &controller_start(state, &run_id, &nonce, &signing_key),
        &state.identity.encryption_key.secret_key,
    )
    .map_err(|rejection| {
        Error::bad_request(
            "invalid_restore_key",
            format!("The sealed restore key was refused ({rejection})"),
        )
    })?;
    Ok(Some(match key {
        RestoreKeyPayload::BackupKey(key) => SuppliedBackupKey::FromAccessClient(key),
        RestoreKeyPayload::RecoveryKey(typed) => SuppliedBackupKey::RecoveryKey(typed),
    }))
}
