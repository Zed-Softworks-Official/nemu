use axum::Json;
use axum::extract::State;
use serde::Serialize;

use crate::error::ApiResult;
use crate::state::ApiState;
use nemu_home::Error;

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
            claimable: nemu_home::pairing::claim::is_claimable(&home.db, home.system.host_time())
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
