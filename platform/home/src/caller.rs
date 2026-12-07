
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct AuthenticatedClient {
    pub access_client_id: Uuid,
    pub label: String,
    pub user_id: Option<String>,
}
