//! `GET /api/session`: the caller's Membership role. The operation is
//! [`nemu_home::session::read_session`], which Relay calls too.

use axum::Json;
use axum::extract::State;

use nemu_home::caller::AuthenticatedClient;
use nemu_home::session::{SessionResource, read_session};

use crate::error::ApiResult;
use crate::state::ApiState;

/// `GET /api/session`
pub(crate) async fn show(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
) -> ApiResult<Json<SessionResource>> {
    Ok(Json(read_session(&state.home, &auth).await?))
}
