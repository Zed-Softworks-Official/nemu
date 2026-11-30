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
use serde::{Deserialize, Serialize};

use nemu_home::caller::AuthenticatedClient;
use nemu_home::pairing::approvals::{
    self, AccessClientApproval, ApprovalStatus, Decision, decide_access_client_approval,
    list_access_client_approvals,
};
use nemu_protocol::DecisionBody;

use crate::error::ApiResult;
use crate::state::ApiState;

/// The domain [`Decision`] a wire [`DecisionBody`] names.
pub(crate) fn decision(body: DecisionBody) -> Decision {
    match body {
        DecisionBody::Approve => Decision::Approve,
        DecisionBody::Deny => Decision::Deny,
    }
}

/// `accessClientApprovalsResponseSchema`
#[derive(Debug, Serialize)]
pub(crate) struct ApprovalsResponse {
    pub approvals: Vec<AccessClientApproval>,
}

/// `decideAccessClientApprovalRequestSchema`
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DecideBody {
    pub decision: DecisionBody,
}

/// `decideAccessClientApprovalResponseSchema`
#[derive(Debug, Serialize)]
pub(crate) struct DecideResponse {
    pub approval: AccessClientApproval,
}

/// `GET /api/access-client-approvals`
pub(crate) async fn list_handler(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
) -> ApiResult<Json<ApprovalsResponse>> {
    let approvals = list_access_client_approvals(&state.home, &auth).await?;
    Ok(Json(ApprovalsResponse { approvals }))
}

/// `POST /api/access-client-approvals/{approvalId}`
pub(crate) async fn decide_handler(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Path(approval_id): Path<String>,
    Json(body): Json<DecideBody>,
) -> ApiResult<Json<DecideResponse>> {
    let approval =
        decide_access_client_approval(&state.home, &auth, &approval_id, decision(body.decision))
            .await?;
    Ok(Json(DecideResponse { approval }))
}

/// `accessClientApprovalStatusSchema`
#[derive(Debug, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub(crate) enum StatusResponse {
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
pub(crate) async fn approval_status(
    State(state): State<ApiState>,
    Path(approval_id): Path<String>,
) -> ApiResult<Json<StatusResponse>> {
    let status = approvals::status(&state.home, &approval_id).await?;
    Ok(Json(match status {
        ApprovalStatus::Pending { expires_at } => StatusResponse::Pending {
            expires_at: expires_at.to_rfc3339(),
        },
        ApprovalStatus::Approved {
            access_client_id,
            membership_id,
            grant,
        } => StatusResponse::Approved {
            controller_id: state.home.identity.controller_id.clone(),
            access_client_id: access_client_id.to_string(),
            membership_id: membership_id.to_string(),
            grant,
        },
        ApprovalStatus::Denied => StatusResponse::Denied,
        ApprovalStatus::Expired => StatusResponse::Expired,
    }))
}
