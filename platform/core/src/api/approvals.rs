//! Access Client approval over LAN and Relay (ADR-0039, NEM-166).
//!
//! Approvers list and decide through the shared operation layer (ADR-0023):
//! [`list_access_client_approvals`] and [`decide_access_client_approval`]
//! back both the LAN routes here and the Relay actions
//! `listAccessClientApprovals` and `decideAccessClientApproval`, so the two
//! paths can't disagree on who may decide. Any Access Client of the
//! requesting Membership may decide, and so may any Owner.
//!
//! The waiting Access Client has no Local session. It reads its request by
//! approval ID with [`approval_status`], unauthenticated and LAN-only: the
//! ID is its credential.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use crate::api::auth::AuthenticatedClient;
use crate::api::error::{ApiError, ApiResult};
use crate::api::members::require_active_member;
use crate::pairing::approvals::{
    self, AccessClientApproval, ApprovalError, ApprovalStatus, Decision,
};
use crate::pairing::exchange::tombstoned_keys;
use crate::state::AppState;

impl From<ApprovalError> for ApiError {
    fn from(error: ApprovalError) -> Self {
        match error {
            ApprovalError::TooManyPending => ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "too_many_pending_approvals",
                "This Membership already has the most pending approval requests. Approve, deny or wait for one first.",
            ),
            ApprovalError::NotFound => {
                ApiError::not_found("approval_not_found", "No approval request by this ID")
            }
            ApprovalError::NotPending(state) => ApiError::conflict(
                "approval_not_pending",
                format!("This approval request is already {state}"),
            )
            .with_details(Some(serde_json::json!({ "state": state }))),
            ApprovalError::MembershipInactive => {
                ApiError::forbidden("inactive_membership", "This Membership is not active")
            }
            ApprovalError::KeysInUse => ApiError::conflict(
                "access_client_keys_in_use",
                "These keys already belong to an Access Client. Create new keys and pair again.",
            ),
            ApprovalError::Tombstoned => tombstoned_keys(),
            ApprovalError::Internal(message) => ApiError::internal(message),
        }
    }
}

/// `accessClientApprovalsResponseSchema`
#[derive(Debug, Serialize)]
pub struct ApprovalsResponse {
    pub approvals: Vec<AccessClientApproval>,
}

/// `accessClientApprovalDecisionSchema`
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DecisionBody {
    Approve,
    Deny,
}

impl From<DecisionBody> for Decision {
    fn from(body: DecisionBody) -> Self {
        match body {
            DecisionBody::Approve => Decision::Approve,
            DecisionBody::Deny => Decision::Deny,
        }
    }
}

/// `decideAccessClientApprovalRequestSchema`
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DecideBody {
    pub decision: DecisionBody,
}

/// `decideAccessClientApprovalResponseSchema`
#[derive(Debug, Serialize)]
pub struct DecideResponse {
    pub approval: AccessClientApproval,
}

/// Pending requests the caller may decide. An Owner's list covers every
/// Membership.
pub async fn list_access_client_approvals(
    state: &AppState,
    auth: &AuthenticatedClient,
) -> ApiResult<Vec<AccessClientApproval>> {
    let approver = require_active_member(state, auth).await?;
    Ok(approvals::list_pending(state, &approver).await?)
}

/// Approves or denies a pending request, recording the caller's Access
/// Client as the approver.
pub async fn decide_access_client_approval(
    state: &AppState,
    auth: &AuthenticatedClient,
    approval_id: &str,
    decision: Decision,
) -> ApiResult<AccessClientApproval> {
    let approver = require_active_member(state, auth).await?;
    Ok(approvals::decide(
        state,
        &approver,
        auth.access_client_id,
        approval_id,
        decision,
    )
    .await?)
}

/// `GET /api/access-client-approvals`
pub async fn list_handler(
    State(state): State<AppState>,
    auth: AuthenticatedClient,
) -> ApiResult<Json<ApprovalsResponse>> {
    let approvals = list_access_client_approvals(&state, &auth).await?;
    Ok(Json(ApprovalsResponse { approvals }))
}

/// `POST /api/access-client-approvals/{approvalId}`
pub async fn decide_handler(
    State(state): State<AppState>,
    auth: AuthenticatedClient,
    Path(approval_id): Path<String>,
    Json(body): Json<DecideBody>,
) -> ApiResult<Json<DecideResponse>> {
    let approval =
        decide_access_client_approval(&state, &auth, &approval_id, body.decision.into()).await?;
    Ok(Json(DecideResponse { approval }))
}

/// `accessClientApprovalStatusSchema`
#[derive(Debug, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum StatusResponse {
    #[serde(rename_all = "camelCase")]
    Pending {
        expires_at: String,
    },
    #[serde(rename_all = "camelCase")]
    Approved {
        controller_id: String,
        access_client_id: String,
        membership_id: String,
        grant: String,
    },
    Denied,
    Expired,
}

/// `GET /api/pairing/approvals/{approvalId}`: the waiting Access Client's
/// view of its request. Unauthenticated; the approval ID is the credential.
pub async fn approval_status(
    State(state): State<AppState>,
    Path(approval_id): Path<String>,
) -> ApiResult<Json<StatusResponse>> {
    let status = approvals::status(&state, &approval_id).await?;
    Ok(Json(match status {
        ApprovalStatus::Pending { expires_at } => StatusResponse::Pending {
            expires_at: expires_at.to_rfc3339(),
        },
        ApprovalStatus::Approved {
            access_client_id,
            membership_id,
            grant,
        } => StatusResponse::Approved {
            controller_id: state.identity.controller_id.clone(),
            access_client_id: access_client_id.to_string(),
            membership_id: membership_id.to_string(),
            grant,
        },
        ApprovalStatus::Denied => StatusResponse::Denied,
        ApprovalStatus::Expired => StatusResponse::Expired,
    }))
}
