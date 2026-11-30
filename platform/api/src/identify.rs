use axum::Json;
use axum::extract::State;
use serde::Serialize;

use crate::error::ApiResult;
use crate::state::ApiState;
use nemu_home::Error;

/// Until its first registration with Convex the Controller shows neither its
/// ID nor a Claim window (ADR-0041).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IdentifyResponse {
    name: String,
    version: String,
    registered: bool,
    #[serde(flatten)]
    registration: Option<Registered>,
}

impl IdentifyResponse {
    fn new(name: String, version: String, registration: Option<Registered>) -> Self {
        Self {
            name,
            version,
            registered: registration.is_some(),
            registration,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Registered {
    controller_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    lan_hostname: Option<String>,
    /// Whether a First-Owner claim would be accepted now. Never who claimed
    /// the Home: that is only for the host (ADR-0039).
    claimable: bool,
}

pub(crate) async fn identify(State(state): State<ApiState>) -> ApiResult<Json<IdentifyResponse>> {
    let home = &state.home;
    let registered = nemu_home::identity::is_registered(&home.db, &home.identity.controller_id)
        .await
        .map_err(Error::internal)?;
    let registration = if registered {
        Some(Registered {
            controller_id: home.identity.controller_id.clone(),
            lan_hostname: nemu_home::identity::current_lan_hostname(&home.db).await,
            claimable: nemu_home::pairing::claim::is_claimable(&home.db, chrono::Utc::now())
                .await
                .map_err(Error::internal)?,
        })
    } else {
        None
    };
    Ok(Json(IdentifyResponse::new(
        home.identity.name.clone(),
        state.version.to_string(),
        registration,
    )))
}
