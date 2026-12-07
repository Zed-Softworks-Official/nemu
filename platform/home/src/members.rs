use serde::Serialize;
use uuid::Uuid;

use crate::account_proof::AccountIdentity;
use crate::audit::{self, AuditKind, AuditWrite};
use crate::caller::AuthenticatedClient;
use crate::db::models::Member;
use crate::error::{Error, Result};
use crate::pairing::access_clients::list_access_clients;
use crate::pairing::claim::{self, ClaimError, ClaimOutcome};
use crate::pairing::members::{
    activate_pending_member_on, delete_member, find_member_by_email, find_member_by_user_id,
    get_member, insert_member, list_members, normalize_email,
};
use crate::state::Home;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MemberResource {
    pub(crate) id: String,
    pub(crate) user_id: Option<String>,
    pub(crate) email: String,
    pub(crate) display_name: Option<String>,
    pub(crate) role: String,
    pub(crate) status: String,
    pub(crate) created_at: String,
}

impl From<&Member> for MemberResource {
    fn from(member: &Member) -> Self {
        Self {
            id: member.id.to_string(),
            user_id: member.user_id.clone(),
            email: member.email.clone(),
            display_name: member.display_name.clone(),
            role: member.role.clone(),
            status: member.status.clone(),
            created_at: member.created_at.to_rfc3339(),
        }
    }
}

pub async fn list_household_members(state: &Home) -> Result<Vec<MemberResource>> {
    let members = list_members(&state.db).await.map_err(Error::internal)?;
    Ok(members.iter().map(MemberResource::from).collect())
}

pub async fn invite_member(
    state: &Home,
    auth: &AuthenticatedClient,
    email: &str,
) -> Result<MemberResource> {
    require_owner(state, auth).await?;
    let email =
        normalize_email(email).map_err(|message| Error::bad_request("invalid_email", message))?;

    if let Some(existing) = find_member_by_email(&state.db, &email)
        .await
        .map_err(Error::internal)?
    {
        return Ok(MemberResource::from(&existing));
    }

    let member = insert_member(
        &state.db,
        None,
        &email,
        None,
        "member",
        "pending",
        Some(AuditWrite {
            kind: AuditKind::MembershipChange,
            actor_user_id: auth.user_id.clone(),
            summary: format!("invited {email}"),
            detail: serde_json::json!({ "action": "invite", "email": email, "role": "member" }),
        }),
    )
    .await
    .map_err(Error::internal)?;
    Ok(MemberResource::from(&member))
}

pub async fn remove_member(
    state: &Home,
    auth: &AuthenticatedClient,
    member_id: &str,
) -> Result<()> {
    let id = Uuid::parse_str(member_id)
        .map_err(|_| Error::bad_request("invalid_id", "member id must be a UUID"))?;
    let target = get_member(&state.db, id)
        .await
        .map_err(Error::internal)?
        .ok_or_else(|| Error::not_found("not_found", "Member not found"))?;

    let actor = member_for_client(state, auth).await?;
    let is_self = actor
        .as_ref()
        .and_then(|member| member.user_id.as_deref())
        .is_some_and(|user_id| target.user_id.as_deref() == Some(user_id))
        || actor.as_ref().is_some_and(|member| member.id == target.id);

    if !is_self {
        require_owner(state, auth).await?;
    }

    if target.role == "owner" {
        let owners = list_members(&state.db)
            .await
            .map_err(Error::internal)?
            .into_iter()
            .filter(|member| member.role == "owner")
            .count();
        if owners <= 1 {
            return Err(Error::forbidden(
                "last_owner",
                "Cannot remove the last owner",
            ));
        }
    }

    // Deleting the Member deletes (and tombstones) its Access Clients.
    let access_clients: Vec<Uuid> = list_access_clients(&state.db)
        .await
        .map_err(Error::internal)?
        .into_iter()
        .filter(|(_, member)| member.id == target.id)
        .map(|(access_client, _)| access_client.id)
        .collect();
    let deleted = delete_member(
        &state.db,
        &state.identity.controller_id,
        id,
        Some(AuditWrite {
            kind: AuditKind::MembershipChange,
            actor_user_id: actor.as_ref().and_then(|member| member.user_id.clone()),
            summary: format!("removed member {}", target.email),
            detail: serde_json::json!({
                "action": "remove",
                "memberId": target.id,
                "email": target.email,
                "role": target.role,
            }),
        }),
    )
    .await
    .map_err(Error::internal)?;
    for access_client in access_clients {
        state.drop_access_client(access_client);
    }
    crate::backup_key::announce(state)
        .await
        .map_err(Error::internal)?;
    if deleted {
        Ok(())
    } else {
        Err(Error::not_found("not_found", "Member not found"))
    }
}

/// Makes a Membership an Owner or a Member (ADR-0006). Owner-only. The last
/// Owner can't be demoted. Demoting an Owner makes the next Backup key
/// generation in the same transaction, so the demoted Account's Access
/// Clients never hold the key new backups use (ADR-0050). Promoting one
/// changes no key: the new Owner's Access Clients fetch the current one.
pub async fn set_member_role(
    state: &Home,
    auth: &AuthenticatedClient,
    member_id: &str,
    role: &str,
) -> Result<MemberResource> {
    use crate::db::schema::members;
    use diesel::prelude::*;

    let actor = require_owner(state, auth).await?;
    let id = Uuid::parse_str(member_id)
        .map_err(|_| Error::bad_request("invalid_id", "member id must be a UUID"))?;
    if role != "owner" && role != "member" {
        return Err(Error::bad_request(
            "invalid_role",
            "A Membership's role is owner or member",
        ));
    }
    let role = role.to_string();
    let controller_id = state.identity.controller_id.clone();
    let conn = state
        .db
        .get()
        .await
        .map_err(|e| Error::internal(format!("db pool error: {e}")))?;
    let updated = conn
        .interact(move |conn| {
            conn.transaction(|conn| -> Result<Member, PairingError> {
                // Locked so two Owners demoting each other can't both pass
                // the last-Owner check.
                let owners = members::table
                    .filter(members::role.eq("owner"))
                    .filter(members::status.eq("active"))
                    .select(members::id)
                    .for_update()
                    .load::<Uuid>(conn)?;
                let target = members::table
                    .find(id)
                    .for_update()
                    .first::<Member>(conn)
                    .optional()?
                    .ok_or_else(|| Error::not_found("not_found", "Member not found"))?;
                if target.role == role {
                    return Ok(target);
                }
                let demoting = target.role == "owner";
                if demoting && owners.iter().all(|owner| *owner == target.id) {
                    return Err(
                        Error::forbidden("last_owner", "Cannot demote the last owner").into(),
                    );
                }
                let updated = diesel::update(members::table.find(id))
                    .set(members::role.eq(&role))
                    .get_result::<Member>(conn)?;
                audit::insert_on(
                    conn,
                    &AuditWrite {
                        kind: AuditKind::MembershipChange,
                        actor_user_id: actor.user_id.clone(),
                        summary: format!("made {} {}", target.email, role),
                        detail: serde_json::json!({
                            "action": "set_role",
                            "memberId": target.id,
                            "email": target.email,
                            "from": target.role,
                            "role": role,
                        }),
                    },
                )?;
                if demoting {
                    crate::backup_key::rotate_on(conn, &controller_id).map_err(Error::internal)?;
                }
                Ok(updated)
            })
        })
        .await
        .map_err(|e| Error::internal(format!("db interact error: {e}")))??;
    crate::backup_key::announce(state)
        .await
        .map_err(Error::internal)?;
    Ok(MemberResource::from(&updated))
}

/// Where a pairing without a Pairing code gets its authority (ADR-0039).
#[derive(Debug)]
pub(crate) enum PairingAuthority {
    /// A First-Owner claim during the Claim window: the Account is now the
    /// Home's first Owner.
    FirstOwnerClaim(Member),
    /// A pending Invitation for the Account's verified email, now active for
    /// that Account. The Invitation is the Owner's approval.
    InvitationAccepted(Member),
    /// An active Owner: the Owner's Account and LAN presence are the
    /// authority, as for the First-Owner claim (NEM-193).
    Owner(Member),
    /// An active Member who is not an Owner: the Member's Account and LAN
    /// presence are the authority, as for an Owner. Pairing runs only on a
    /// Local link, so an Access Client approval is never needed here.
    Member(Member),
}

fn claim_window_closed() -> Error {
    Error::forbidden(
        "claim_window_closed",
        format!(
            "This Controller's Claim window has closed. Reopen it on the Controller's host with `{}`.",
            claim::OPEN_COMMAND
        ),
    )
}

fn not_a_member() -> Error {
    Error::forbidden(
        "not_a_member",
        "This Account is not a member of this Home and has no Invitation to it",
    )
}

/// Why a pairing transaction ended without binding anything. Either one
/// rolls back everything the transaction wrote.
#[derive(Debug)]
pub(crate) enum PairingError {
    Refused(Error),
    Database(diesel::result::Error),
}

impl From<diesel::result::Error> for PairingError {
    fn from(error: diesel::result::Error) -> Self {
        Self::Database(error)
    }
}

impl From<Error> for PairingError {
    fn from(error: Error) -> Self {
        Self::Refused(error)
    }
}

impl From<PairingError> for Error {
    fn from(error: PairingError) -> Self {
        match error {
            PairingError::Refused(error) => error,
            PairingError::Database(error) => Error::internal(error.to_string()),
        }
    }
}

/// Resolves a verified Account's authority to pair a new Access Client, in
/// the spec's order (NEM-159 "Authority resolution"), inside the caller's
/// transaction. The caller binds the Access Client in that same
/// transaction, so a claim or an accepted Invitation is undone when the
/// bind fails. The Account comes only from a verified `nemu-pairing` token.
/// The caller refuses tombstoned keys before calling this.
///
/// 1. No Members yet: a First-Owner claim if the Claim window is open.
/// 2. An active Owner: pair on the Owner's Account (NEM-193).
/// 3. Another active Membership: pair on the Member's Account.
/// 4. A pending Invitation for the verified email: accept it.
/// 5. Otherwise `not_a_member`.
pub(crate) fn resolve_pairing_authority_on(
    conn: &mut diesel::PgConnection,
    account: &AccountIdentity,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<PairingAuthority, PairingError> {
    use crate::db::schema::members;
    use diesel::prelude::*;

    match claim::claim_first_owner_on(conn, account, now) {
        Ok(ClaimOutcome::Claimed(owner)) => return Ok(PairingAuthority::FirstOwnerClaim(owner)),
        Ok(ClaimOutcome::WindowClosed) => return Err(claim_window_closed().into()),
        // The Home has Members (perhaps from a claim that just won the
        // race); resolve as on a claimed Home.
        Ok(ClaimOutcome::AlreadyClaimed) => {}
        Err(ClaimError::InvalidEmail(message)) => {
            return Err(Error::bad_request("invalid_email", message).into());
        }
        Err(ClaimError::Database(error)) => return Err(error.into()),
    }

    let subject = account.subject.trim();
    if let Some(member) = members::table
        .filter(members::user_id.eq(subject))
        .first::<Member>(conn)
        .optional()?
        && member.status == "active"
    {
        if member.role == "owner" {
            return Ok(PairingAuthority::Owner(member));
        }
        return Ok(PairingAuthority::Member(member));
    }

    let email = normalize_email(&account.email)
        .map_err(|message| Error::bad_request("invalid_email", message))?;
    let Some(invitation) = members::table
        .filter(members::email.eq(&email))
        .first::<Member>(conn)
        .optional()?
        .filter(|member| {
            member.status == "pending" && member.user_id.as_deref().is_none_or(|id| id == subject)
        })
    else {
        return Err(not_a_member().into());
    };
    // Only a still-pending Invitation activates: an Owner may have revoked
    // it since the read above.
    let Some(accepted) = activate_pending_member_on(
        conn,
        invitation.id,
        subject,
        account.display_name.as_deref(),
    )?
    else {
        return Err(not_a_member().into());
    };
    audit::insert_on(
        conn,
        &AuditWrite {
            kind: AuditKind::MembershipChange,
            actor_user_id: Some(subject.to_string()),
            summary: format!("accepted invitation for {} by pairing", invitation.email),
            detail: serde_json::json!({
                "action": "accept_invitation",
                "method": "pairing",
                "memberId": invitation.id,
                "email": invitation.email,
                "role": invitation.role,
            }),
        },
    )?;
    Ok(PairingAuthority::InvitationAccepted(accepted))
}

/// The caller's Membership, which must be active. Owners and Members both pass.
pub async fn require_active_member(state: &Home, auth: &AuthenticatedClient) -> Result<Member> {
    let member = member_for_client(state, auth).await?.ok_or_else(|| {
        Error::forbidden(
            "bootstrap_required",
            "Link this dashboard to a household account first",
        )
    })?;
    if member.status != "active" {
        return Err(Error::forbidden(
            "inactive_membership",
            "This Membership is not active",
        ));
    }
    Ok(member)
}

pub async fn require_owner(state: &Home, auth: &AuthenticatedClient) -> Result<Member> {
    let member = member_for_client(state, auth).await?.ok_or_else(|| {
        Error::forbidden(
            "bootstrap_required",
            "Link this dashboard to a household account first",
        )
    })?;
    audit::authorize_read(&member.role, &member.status)
        .map_err(|_| Error::forbidden("owner_required", "Only the home owner can do that"))?;
    Ok(member)
}

async fn member_for_client(state: &Home, auth: &AuthenticatedClient) -> Result<Option<Member>> {
    if let Some(user_id) = auth.user_id.as_deref() {
        return find_member_by_user_id(&state.db, user_id)
            .await
            .map_err(Error::internal);
    }
    Ok(None)
}
