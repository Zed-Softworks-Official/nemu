//! Verified local pairing (ADR-0037): the Controller's side of CPace.
//!
//! A pairing run is three requests on the home network:
//!
//! 1. [`start_run`]: the Controller picks a fresh `sid` and signs a start
//!    for the run, as a signed run does, so the Access Client can seal to it.
//! 2. [`exchange`]: the Access Client sends `Ya`, its public keys and the
//!    Account's `nemu-pairing` token sealed to the signed start (a passive
//!    listener never sees it); the Controller verifies the token, then
//!    answers with `Yb`, its public keys and its confirmation tag. This step
//!    takes one guess from the Recovery Key.
//! 3. [`confirm`]: the Access Client sends its confirmation tag. Only then
//!    does the Controller check that the verified Account is an active Owner
//!    and issue an Access grant.
//!
//! CPace now serves only Recovery Key Owner authorization (ADR-0012). The
//! verified token names the Account, so recovery can't claim an arbitrary
//! one. Every other pairing is a signed run (ADR-0039, [`super::signed`]).
//! Runs live in Controller memory only.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::error::ErrorKind;
use diesel::prelude::*;
use rand::Rng;
use uuid::Uuid;

use crate::account_proof::AccountIdentity;
use crate::audit::{self, AuditKind, AuditWrite};
use crate::db::models::Member;
use crate::error::{Error, Result};
use crate::members::PairingError;
use crate::pairing::access_clients::{
    AccessClientInput, AccessClientInsertError, insert_access_client_on, insert_error,
};
use crate::pairing::signed::verify_account;
use crate::pairing::tombstones::keys_tombstoned;
use crate::relay_crypto::cpace::{
    InitiatorMessage, PairingContext, PartyKeys, Responder, ResponderMessage,
};
use crate::relay_crypto::envelope::TOMBSTONED_ACCESS_CLIENT;
use crate::relay_crypto::grant::{AccessGrant, issue_grant};
use crate::relay_crypto::local_pairing::{
    self, NONCE_LEN as START_NONCE_LEN, PairRequestRejection, PairingStart, SealedRecoveryToken,
    SignedPairingStart,
};
use crate::relay_crypto::public_keys::{acceptable_encryption_key, acceptable_signing_key};
use crate::state::Home;

/// How long a run may take from start to confirmation.
pub(crate) const RUN_TTL: Duration = Duration::from_secs(120);
/// Runs held at once; the oldest is dropped beyond this.
const MAX_RUNS: usize = 32;
pub(crate) const SID_LEN: usize = 16;
/// Recovery Key guesses allowed per [`RECOVERY_WINDOW`].
pub const MAX_RECOVERY_ATTEMPTS: usize = 5;
pub(crate) const RECOVERY_WINDOW: Duration = Duration::from_secs(60 * 60);
/// Settings key holding the Recovery Key. Nothing writes it yet: generating
/// the offline Recovery Key at first-Owner setup is its own roadmap item.
pub const RECOVERY_KEY_SETTING: &str = "recovery_key";

/// The secret a CPace run is keyed by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PairingSecret {
    /// The offline Recovery Key: authorizes a new Owner Access Client only.
    RecoveryKey,
}

/// What the Access Client sends with its CPace message. The Account is never
/// taken from the client: only the pairing token, sealed to the run, which
/// the Controller opens and verifies.
#[derive(Debug, Clone)]
pub struct PairingClaims {
    pub client_label: String,
    pub sealed_token: SealedRecoveryToken,
}

#[derive(Debug, Clone)]
pub struct StartedRun {
    pub run_id: Uuid,
    pub sid: [u8; SID_LEN],
    /// The run's start, signed by the Controller's identity key.
    pub start: SignedPairingStart,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedAccessClient {
    pub controller_id: String,
    pub access_client_id: Uuid,
    pub membership_id: Uuid,
    pub grant: String,
}

struct Run {
    started_at: Instant,
    flow: Flow,
}

/// What a run is for. CPace and signed runs share the TTL and the cap.
enum Flow {
    /// A CPace run (ADR-0037).
    Cpace(CpaceRun),
    /// A signed start awaiting its sealed pair request (ADR-0039). Holds the
    /// nonce the Controller signed; the run is consumed by its one request.
    Signed { nonce: [u8; START_NONCE_LEN] },
}

struct CpaceRun {
    sid: [u8; SID_LEN],
    /// The nonce of the run's signed start, which its sealed token names.
    nonce: [u8; START_NONCE_LEN],
    secret: PairingSecret,
    stage: Stage,
}

enum Stage {
    Started,
    Exchanged(Box<Exchanged>),
}

struct Exchanged {
    responder: Responder,
    client_label: String,
    /// The Account the verified pairing token names.
    account: AccountIdentity,
}

#[derive(Default)]
struct Inner {
    runs: HashMap<Uuid, Run>,
    recovery_attempts: VecDeque<Instant>,
}

/// Pairing runs in progress, in Controller memory.
#[derive(Default)]
pub struct PairingRuns {
    inner: Mutex<Inner>,
}

impl PairingRuns {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn insert(&self, secret: PairingSecret) -> (Uuid, [u8; SID_LEN], [u8; START_NONCE_LEN]) {
        let mut sid = [0u8; SID_LEN];
        rand::rng().fill_bytes(&mut sid);
        let mut nonce = [0u8; START_NONCE_LEN];
        rand::rng().fill_bytes(&mut nonce);
        let run_id = self.insert_flow(Flow::Cpace(CpaceRun {
            sid,
            nonce,
            secret,
            stage: Stage::Started,
        }));
        (run_id, sid, nonce)
    }

    /// Starts a signed run with a fresh nonce.
    pub(crate) fn insert_signed(&self) -> (Uuid, [u8; START_NONCE_LEN]) {
        let mut nonce = [0u8; START_NONCE_LEN];
        rand::rng().fill_bytes(&mut nonce);
        (self.insert_flow(Flow::Signed { nonce }), nonce)
    }

    /// Removes a live signed run and returns its nonce. Like every step, this
    /// consumes the run, so a sealed request can never be replayed.
    pub(crate) fn take_signed(&self, run_id: Uuid) -> Option<[u8; START_NONCE_LEN]> {
        match self.take(run_id)?.flow {
            Flow::Signed { nonce } => Some(nonce),
            Flow::Cpace(_) => None,
        }
    }

    fn insert_flow(&self, flow: Flow) -> Uuid {
        let run_id = Uuid::new_v4();
        let now = Instant::now();
        let mut inner = self.lock();
        inner
            .runs
            .retain(|_, run| now.duration_since(run.started_at) < RUN_TTL);
        while inner.runs.len() >= MAX_RUNS {
            let Some(oldest) = inner
                .runs
                .iter()
                .min_by_key(|(_, run)| run.started_at)
                .map(|(id, _)| *id)
            else {
                break;
            };
            inner.runs.remove(&oldest);
        }
        inner.runs.insert(
            run_id,
            Run {
                started_at: now,
                flow,
            },
        );
        run_id
    }

    /// Removes and returns a live run. Every step consumes the run it acts on,
    /// so a step can never be repeated.
    fn take(&self, run_id: Uuid) -> Option<Run> {
        let run = self.lock().runs.remove(&run_id)?;
        (run.started_at.elapsed() < RUN_TTL).then_some(run)
    }

    fn put_back(&self, run_id: Uuid, run: Run) {
        self.lock().runs.insert(run_id, run);
    }

    /// Takes one Recovery Key guess, or `false` when they are used up.
    fn take_recovery_attempt(&self) -> bool {
        let now = Instant::now();
        let mut inner = self.lock();
        while inner
            .recovery_attempts
            .front()
            .is_some_and(|at| now.duration_since(*at) >= RECOVERY_WINDOW)
        {
            inner.recovery_attempts.pop_front();
        }
        if inner.recovery_attempts.len() >= MAX_RECOVERY_ATTEMPTS {
            return false;
        }
        inner.recovery_attempts.push_back(now);
        true
    }

    fn clear_recovery_attempts(&self) {
        self.lock().recovery_attempts.clear();
    }
}

/// The Recovery Key didn't match. CPace can't tell a wrong key from an
/// impostor Controller, so neither side learns more than this.
fn recovery_refused() -> Error {
    Error::new(
        ErrorKind::Unauthorized,
        "invalid_recovery_key",
        "The Recovery Key is wrong",
    )
}

pub(crate) fn tombstoned_keys() -> Error {
    Error::forbidden(
        TOMBSTONED_ACCESS_CLIENT,
        "These keys belong to a revoked Access Client. Create new keys and pair again.",
    )
}

pub(crate) fn run_not_found() -> Error {
    Error::not_found(
        "pairing_run_not_found",
        "This pairing attempt expired. Start pairing again.",
    )
}

fn controller_keys(state: &Home) -> PartyKeys {
    PartyKeys {
        signing_key: state
            .identity
            .keypair
            .signing_key
            .verifying_key()
            .to_bytes(),
        encryption_key: state.identity.encryption_key.public_key,
    }
}

/// Step 1: a fresh run, its `sid`, and its signed start.
pub fn start_run(state: &Home, secret: PairingSecret) -> StartedRun {
    let (run_id, sid, nonce) = state.pairing_runs.insert(secret);
    let signing_key = controller_keys(state).signing_key;
    let run = run_id.to_string();
    let start = local_pairing::sign_start(
        &state.identity.keypair.signing_key,
        &run_start(state, &run, &nonce, &signing_key),
    );
    StartedRun { run_id, sid, start }
}

fn run_start<'a>(
    state: &'a Home,
    run_id: &'a str,
    nonce: &'a [u8; START_NONCE_LEN],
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

/// Opens the run's sealed `nemu-pairing` token.
fn open_token(
    state: &Home,
    run_id: Uuid,
    nonce: &[u8; START_NONCE_LEN],
    sealed: &SealedRecoveryToken,
) -> Result<String> {
    let run = run_id.to_string();
    let signing_key = controller_keys(state).signing_key;
    local_pairing::open_recovery_token(
        sealed,
        &run_start(state, &run, nonce, &signing_key),
        &state.identity.encryption_key.secret_key,
    )
    .map_err(|rejection: PairRequestRejection| {
        Error::bad_request(
            "invalid_pairing_message",
            format!("The sealed pairing token was refused ({rejection})"),
        )
    })
}

fn validate_label(label: &str) -> Result<()> {
    if label.trim().is_empty() {
        return Err(Error::bad_request(
            "invalid_label",
            "clientLabel is required",
        ));
    }
    Ok(())
}

fn validate_token(pairing_token: &str) -> Result<()> {
    if pairing_token.trim().is_empty() {
        return Err(Error::new(
            ErrorKind::Unauthorized,
            "invalid_account_proof",
            "pairingToken is required. Sign in again.",
        ));
    }
    Ok(())
}

/// Step 2: verify the Account's pairing token, then answer the Access
/// Client's CPace message. Takes one guess from the secret the run is keyed
/// by, and only for a verified Account.
pub async fn exchange(
    state: &Home,
    run_id: Uuid,
    message: &InitiatorMessage,
    claims: PairingClaims,
) -> Result<ResponderMessage> {
    validate_label(&claims.client_label)?;
    let run = state.pairing_runs.take(run_id).ok_or_else(run_not_found)?;
    let started_at = run.started_at;
    let Flow::Cpace(mut run) = run.flow else {
        return Err(run_not_found());
    };
    if !matches!(run.stage, Stage::Started) {
        return Err(run_not_found());
    }
    let pairing_token = open_token(state, run_id, &run.nonce, &claims.sealed_token)?;
    validate_token(&pairing_token)?;

    // Verified before a guess is spent, so a caller without a valid token
    // can't use up the Recovery Key's attempts.
    let account = verify_account(state, &pairing_token).await?;
    let secret = match run.secret {
        PairingSecret::RecoveryKey => {
            let recovery_key = crate::identity::read_setting(&state.db, RECOVERY_KEY_SETTING)
                .await
                .map_err(Error::internal)?
                .ok_or_else(|| {
                    Error::conflict("recovery_unavailable", "This Home has no Recovery Key")
                })?;
            if !state.pairing_runs.take_recovery_attempt() {
                return Err(Error::new(
                    ErrorKind::TooManyRequests,
                    "too_many_attempts",
                    "Too many Recovery Key attempts. Try again later.",
                ));
            }
            recovery_key
        }
    };

    let ctx = PairingContext {
        code: &secret,
        controller_id: &state.identity.controller_id,
        sid: &run.sid,
    };
    let (responder, reply) = Responder::respond(&ctx, &controller_keys(state), message)
        .map_err(|error| Error::bad_request("invalid_pairing_message", error.to_string()))?;
    run.stage = Stage::Exchanged(Box::new(Exchanged {
        responder,
        client_label: claims.client_label,
        account,
    }));
    state.pairing_runs.put_back(
        run_id,
        Run {
            started_at,
            flow: Flow::Cpace(run),
        },
    );
    Ok(reply)
}

/// Step 3: check the Access Client's confirmation tag, then bind its keys to
/// a Membership and issue the Access grant.
pub async fn confirm(state: &Home, run_id: Uuid, tag_a: &[u8]) -> Result<PairedAccessClient> {
    let run = state.pairing_runs.take(run_id).ok_or_else(run_not_found)?;
    let Flow::Cpace(run) = run.flow else {
        return Err(run_not_found());
    };
    let Stage::Exchanged(exchanged) = run.stage else {
        return Err(run_not_found());
    };
    let Exchanged {
        responder,
        client_label,
        account,
    } = *exchanged;
    let outcome = responder.confirm(tag_a).map_err(|_| recovery_refused())?;
    let keys = outcome.access_client_keys;
    if !acceptable_signing_key(&keys.signing_key)
        || !acceptable_encryption_key(&keys.encryption_key)
    {
        return Err(Error::bad_request(
            "invalid_access_client_keys",
            "The Access Client's public keys are not usable",
        ));
    }
    // Refused before the Recovery Key attempts are reset.
    if keys_tombstoned(&state.db, keys.signing_key, keys.encryption_key)
        .await
        .map_err(Error::internal)?
    {
        return Err(tombstoned_keys());
    }

    let member = match run.secret {
        PairingSecret::RecoveryKey => {
            state.pairing_runs.clear_recovery_attempts();
            recovering_owner(state, &account.subject).await?
        }
    };

    bind_access_client(
        state,
        &member,
        client_label.trim(),
        keys.signing_key,
        keys.encryption_key,
        serde_json::json!(run.secret),
    )
    .await
}

/// The keys an Access Client pairs with, and its label.
#[derive(Debug, Clone)]
pub struct AccessClientBinding {
    pub label: String,
    pub signing_key: [u8; 32],
    pub encryption_key: [u8; 32],
}

fn keys_in_use() -> Error {
    Error::conflict(
        "access_client_keys_in_use",
        "These keys already belong to an Access Client. Create new keys and pair again.",
    )
}

fn bind_refused(error: AccessClientInsertError) -> Error {
    match error {
        AccessClientInsertError::KeysInUse => keys_in_use(),
        AccessClientInsertError::Tombstoned => tombstoned_keys(),
        AccessClientInsertError::Internal(message) => Error::internal(message),
    }
}

/// Binds new Access Client keys to `member` and audits the pairing under
/// `method`, inside the caller's transaction. Returns the new Access
/// Client's ID; the caller issues the grant ([`grant_for`]) once the
/// transaction commits. A refusal is an error, so the caller's transaction
/// rolls back whatever it wrote before the bind.
pub(crate) fn bind_access_client_on(
    conn: &mut PgConnection,
    member: &Member,
    binding: &AccessClientBinding,
    method: &serde_json::Value,
) -> Result<Uuid, Error> {
    let access_client_id = Uuid::new_v4();
    insert_access_client_on(
        conn,
        &AccessClientInput {
            id: access_client_id,
            member_id: member.id,
            label: binding.label.clone(),
            signing_key: binding.signing_key,
            encryption_key: binding.encryption_key,
        },
    )
    .map_err(|error| bind_refused(insert_error(error)))?;
    audit::insert_on(
        conn,
        &AuditWrite {
            kind: AuditKind::AccessClientPaired,
            actor_user_id: member.user_id.clone(),
            summary: format!("paired access client {}", binding.label),
            detail: serde_json::json!({
                "action": "pair",
                "label": binding.label,
                "accessClientId": access_client_id,
                "method": method,
            }),
        },
    )
    .map_err(|error| Error::internal(error.to_string()))?;
    Ok(access_client_id)
}

/// The Access grant for an Access Client bound to `membership_id`.
pub(crate) fn grant_for(
    state: &Home,
    access_client_id: Uuid,
    membership_id: Uuid,
    binding: &AccessClientBinding,
) -> PairedAccessClient {
    let grant = issue_grant(
        &AccessGrant {
            controller_id: state.identity.controller_id.clone(),
            access_client_id: access_client_id.to_string(),
            membership_id: membership_id.to_string(),
            signing_key: binding.signing_key,
            encryption_key: binding.encryption_key,
            issued_at: chrono::Utc::now().timestamp().max(0) as u64,
        },
        &state.identity.keypair.signing_key,
    );
    PairedAccessClient {
        controller_id: state.identity.controller_id.clone(),
        access_client_id,
        membership_id,
        grant,
    }
}

/// Binds new Access Client keys to an existing `member` in a transaction of
/// its own, audits the pairing under `method`, and issues the Access grant.
pub async fn bind_access_client(
    state: &Home,
    member: &Member,
    label: &str,
    signing_key: [u8; 32],
    encryption_key: [u8; 32],
    method: serde_json::Value,
) -> Result<PairedAccessClient> {
    let binding = AccessClientBinding {
        label: label.to_string(),
        signing_key,
        encryption_key,
    };
    let conn = state
        .db
        .get()
        .await
        .map_err(|error| Error::internal(format!("db pool error: {error}")))?;
    let bound = {
        let member = member.clone();
        let binding = binding.clone();
        conn.interact(move |conn| {
            conn.transaction(|conn| -> Result<Uuid, PairingError> {
                Ok(bind_access_client_on(conn, &member, &binding, &method)?)
            })
        })
        .await
        .map_err(|error| Error::internal(format!("db interact error: {error}")))?
        .map_err(Error::from)?
    };
    Ok(grant_for(state, bound, member.id, &binding))
}

/// Recovery authorizes a new Access Client for an Owner who lost every other
/// one, so the verified Account must already hold an active Owner Membership.
async fn recovering_owner(state: &Home, user_id: &str) -> Result<Member> {
    let member = crate::pairing::members::find_member_by_user_id(&state.db, user_id.trim())
        .await
        .map_err(Error::internal)?;
    match member {
        Some(member) if member.role == "owner" && member.status == "active" => Ok(member),
        _ => Err(Error::forbidden(
            "owner_required",
            "The Recovery Key only authorizes an Owner of this Home",
        )),
    }
}
