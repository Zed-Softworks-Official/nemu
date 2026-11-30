use axum::Json;
use axum::extract::State;
use serde::{Deserialize, Serialize};

use crate::error::ApiResult;
use crate::state::ApiState;
use nemu_home::caller::AuthenticatedClient;
use nemu_home::commissioning::{self, Via};

#[derive(Deserialize)]
pub(crate) struct PermitJoinBody {
    pub seconds: Option<u32>,
}

#[derive(Serialize)]
pub(crate) struct PermitJoinResponse {
    pub ok: bool,
    pub seconds: u32,
}

pub(crate) async fn permit_join(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Json(body): Json<PermitJoinBody>,
) -> ApiResult<Json<PermitJoinResponse>> {
    let seconds =
        commissioning::permit_zigbee_join(&state.home, &auth, Via::Lan, body.seconds).await?;
    Ok(Json(PermitJoinResponse { ok: true, seconds }))
}
