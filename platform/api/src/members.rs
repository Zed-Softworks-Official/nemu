use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use nemu_home::caller::AuthenticatedClient;
use nemu_home::members::{MemberResource, invite_member, list_household_members, remove_member};

use crate::error::ApiResult;
use crate::state::ApiState;

#[derive(Serialize)]
pub(crate) struct MembersResponse {
    pub members: Vec<MemberResource>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InviteMemberBody {
    pub email: String,
}

pub(crate) async fn list_members_handler(
    State(state): State<ApiState>,
    _auth: AuthenticatedClient,
) -> ApiResult<Json<MembersResponse>> {
    let members = list_household_members(&state.home).await?;
    Ok(Json(MembersResponse { members }))
}

pub(crate) async fn invite_member_handler(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Json(body): Json<InviteMemberBody>,
) -> ApiResult<(StatusCode, Json<MemberResource>)> {
    let member = invite_member(&state.home, &auth, &body.email).await?;
    Ok((StatusCode::CREATED, Json(member)))
}

pub(crate) async fn delete_member_handler(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    remove_member(&state.home, &auth, &id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Leaving a Home: ends the caller's own Membership.
pub(crate) async fn leave_home_handler(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
) -> ApiResult<StatusCode> {
    nemu_home::access::leave_home(&state.home, &auth).await?;
    Ok(StatusCode::NO_CONTENT)
}
