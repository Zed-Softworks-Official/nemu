use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use nemu_home::caller::AuthenticatedClient;
use nemu_home::members::{MemberResource, invite_member, list_household_members, remove_member};

use crate::error::ApiResult;
use crate::state::ApiState;

#[derive(Serialize)]
pub struct MembersResponse {
    pub members: Vec<MemberResource>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteMemberBody {
    pub email: String,
}

pub async fn list_members_handler(
    State(state): State<ApiState>,
    _auth: AuthenticatedClient,
) -> ApiResult<Json<MembersResponse>> {
    let members = list_household_members(&state).await?;
    Ok(Json(MembersResponse { members }))
}

pub async fn invite_member_handler(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Json(body): Json<InviteMemberBody>,
) -> ApiResult<(StatusCode, Json<MemberResource>)> {
    let member = invite_member(&state, &auth, &body.email).await?;
    Ok((StatusCode::CREATED, Json(member)))
}

pub async fn delete_member_handler(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    remove_member(&state, &auth, &id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Leaving a Home: ends the caller's own Membership.
pub async fn leave_home_handler(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
) -> ApiResult<StatusCode> {
    nemu_home::access::leave_home(&state, &auth).await?;
    Ok(StatusCode::NO_CONTENT)
}
