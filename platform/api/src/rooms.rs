use axum::Json;
use axum::extract::{Path, State};
use serde::{Deserialize, Serialize};

use nemu_home::caller::AuthenticatedClient;
use nemu_home::events::RoomResource;
use nemu_home::setup::{self, load_rooms};

use crate::error::ApiResult;
use crate::state::ApiState;

#[derive(Serialize)]
pub(crate) struct RoomsResponse {
    pub rooms: Vec<RoomResource>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateRoomBody {
    pub name: String,
    pub sort_order: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PatchRoomBody {
    pub name: Option<String>,
    pub sort_order: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteRoomBody {
    /// Required; `null` moves the Room's contents to No Room.
    #[serde(deserialize_with = "nemu_protocol::required_nullable")]
    pub destination_room_id: Option<String>,
}

pub(crate) async fn list_rooms(State(state): State<ApiState>) -> ApiResult<Json<RoomsResponse>> {
    Ok(Json(RoomsResponse {
        rooms: load_rooms(&state.home).await?,
    }))
}

pub(crate) async fn create_room(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Json(body): Json<CreateRoomBody>,
) -> ApiResult<(axum::http::StatusCode, Json<RoomResource>)> {
    let room = setup::create_room(&state.home, &auth, &body.name, body.sort_order).await?;
    Ok((axum::http::StatusCode::CREATED, Json(room)))
}

pub(crate) async fn patch_room(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Path(id): Path<String>,
    Json(body): Json<PatchRoomBody>,
) -> ApiResult<Json<RoomResource>> {
    let room = setup::update_room(
        &state.home,
        &auth,
        &id,
        body.name.as_deref(),
        body.sort_order,
    )
    .await?;
    Ok(Json(room))
}

pub(crate) async fn delete_room(
    State(state): State<ApiState>,
    auth: AuthenticatedClient,
    Path(id): Path<String>,
    Json(body): Json<DeleteRoomBody>,
) -> ApiResult<axum::http::StatusCode> {
    setup::delete_room(&state.home, &auth, &id, body.destination_room_id.as_deref()).await?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}
