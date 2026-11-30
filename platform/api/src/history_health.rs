use axum::Json;
use axum::extract::State;

use crate::error::ApiResult;
use crate::state::ApiState;
use nemu_home::caller::AuthenticatedClient;
use nemu_home::capabilities::admission_journal::HistoryHealth;
use nemu_home::members::require_owner;

pub(crate) async fn history_health(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
) -> ApiResult<Json<HistoryHealth>> {
    require_owner(&state.home, &auth).await?;
    Ok(Json(state.home.capabilities.history_health()))
}
