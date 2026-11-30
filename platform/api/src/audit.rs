use axum::Json;
use axum::extract::State;
use serde::Serialize;
use serde_json::Value as JsonValue;

use nemu_home::Error;

use crate::error::ApiResult;
use crate::state::ApiState;
use nemu_home::audit::{self, AuditRow};
use nemu_home::caller::AuthenticatedClient;
use nemu_home::members::require_owner;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AuditRecordResponse {
    pub id: String,
    pub kind: String,
    pub actor_user_id: Option<String>,
    pub summary: String,
    pub detail: JsonValue,
    pub created_at: String,
}

impl From<AuditRow> for AuditRecordResponse {
    fn from(row: AuditRow) -> Self {
        Self {
            id: row.id.to_string(),
            kind: row.kind,
            actor_user_id: row.actor_user_id,
            summary: row.summary,
            detail: row.detail,
            created_at: row.created_at.to_rfc3339(),
        }
    }
}

#[derive(Serialize)]
pub(crate) struct AuditResponse {
    pub records: Vec<AuditRecordResponse>,
}

pub(crate) async fn list_audit(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
) -> ApiResult<Json<AuditResponse>> {
    require_owner(&state.home, &auth).await?;
    let records = audit::list_recent(&state.home.db, 200)
        .await
        .map_err(Error::internal)?;
    Ok(Json(AuditResponse {
        records: records.into_iter().map(AuditRecordResponse::from).collect(),
    }))
}
