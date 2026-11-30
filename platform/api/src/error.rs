use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Serialize;

use nemu_home::events::ErrorBody;
use nemu_home::{Error, ErrorKind};

/// A domain [`Error`] on its way out as an HTTP response: the status comes
/// from its [`ErrorKind`], the JSON body from its code, message and details.
#[derive(Debug)]
pub struct ApiError(Error);

#[derive(Serialize)]
struct ErrorEnvelope {
    error: ErrorBody,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let Error {
            kind,
            code,
            message,
            details,
        } = self.0;
        let body = Json(ErrorEnvelope {
            error: ErrorBody {
                code,
                message,
                details: details.map(|details| *details),
            },
        });
        (status_of(kind), body).into_response()
    }
}

/// The HTTP status for each kind of domain error.
pub fn status_of(kind: ErrorKind) -> StatusCode {
    match kind {
        ErrorKind::BadRequest => StatusCode::BAD_REQUEST,
        ErrorKind::Unauthorized => StatusCode::UNAUTHORIZED,
        ErrorKind::Forbidden => StatusCode::FORBIDDEN,
        ErrorKind::NotFound => StatusCode::NOT_FOUND,
        ErrorKind::Conflict => StatusCode::CONFLICT,
        ErrorKind::TooManyRequests => StatusCode::TOO_MANY_REQUESTS,
        ErrorKind::ServiceUnavailable => StatusCode::SERVICE_UNAVAILABLE,
        ErrorKind::Internal => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

impl From<Error> for ApiError {
    fn from(error: Error) -> Self {
        Self(error)
    }
}

/// Domain errors with their own type answer HTTP through [`Error`], so
/// handlers can `?` them.
macro_rules! through_domain_error {
    ($($error:ty),* $(,)?) => {
        $(impl From<$error> for ApiError {
            fn from(error: $error) -> Self {
                Error::from(error).into()
            }
        })*
    };
}

through_domain_error!(
    nemu_home::setup::SetupError,
    nemu_home::pairing::approvals::ApprovalError,
);

pub(crate) type ApiResult<T> = Result<T, ApiError>;

#[cfg(test)]
mod tests {
    use super::*;

    async fn answer(error: Error) -> (StatusCode, String) {
        let response = ApiError::from(error).into_response();
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, String::from_utf8(body.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn a_domain_error_answers_with_its_kinds_status_and_its_body() {
        assert_eq!(
            answer(Error::not_found("room_not_found", "No such Room")).await,
            (
                StatusCode::NOT_FOUND,
                r#"{"error":{"code":"room_not_found","message":"No such Room"}}"#.to_string()
            )
        );
        assert_eq!(
            answer(
                Error::conflict("room_not_empty", "Move its Devices first")
                    .with_details(Some(serde_json::json!({ "devices": ["d1"] })))
            )
            .await,
            (
                StatusCode::CONFLICT,
                r#"{"error":{"code":"room_not_empty","message":"Move its Devices first","details":{"devices":["d1"]}}}"#
                    .to_string()
            )
        );
        assert_eq!(
            answer(Error::internal("boom")).await,
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                r#"{"error":{"code":"internal_error","message":"boom"}}"#.to_string()
            )
        );
    }
}
