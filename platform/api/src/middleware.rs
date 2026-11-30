use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;

use crate::auth::authenticate;
use crate::error::ApiError;
use crate::state::ApiState;

/// Admits a Local session and hands the caller to the handler.
pub(crate) async fn require_local_session(
    State(state): State<ApiState>,
    mut request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let auth = authenticate(&state, request.headers(), request.uri()).await?;
    request.extensions_mut().insert(auth);
    Ok(next.run(request).await)
}
