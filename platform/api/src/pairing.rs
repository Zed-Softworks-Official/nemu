use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Serialize;

use nemu_home::access_clients::{
    AccessClientResource, list_household_access_clients, revoke_household_access_client,
};
use nemu_home::caller::AuthenticatedClient;

use crate::error::ApiResult;
use crate::state::ApiState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccessClientsResponse {
    pub access_clients: Vec<AccessClientResource>,
}

pub(crate) async fn list_access_clients_handler(
    State(state): State<ApiState>,
    _auth: AuthenticatedClient,
) -> ApiResult<Json<AccessClientsResponse>> {
    let access_clients = list_household_access_clients(&state.home).await?;
    Ok(Json(AccessClientsResponse { access_clients }))
}

pub(crate) async fn revoke_access_client_handler(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    revoke_household_access_client(&state.home, &auth, &id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn revoke_current_handler(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
) -> ApiResult<StatusCode> {
    nemu_home::access::revoke_current(&state.home, &auth).await?;
    Ok(StatusCode::NO_CONTENT)
}
