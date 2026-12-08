use uuid::Uuid;

use crate::db::models::Member;

#[derive(Debug, Clone)]
pub struct AuthenticatedClient {
    pub access_client_id: Uuid,
    pub label: String,
    pub member: Member,
}

impl AuthenticatedClient {
    pub fn user_id(&self) -> Option<String> {
        self.member.user_id.clone()
    }

    pub fn membership(&self) -> Option<&Member> {
        self.member.user_id.as_ref().map(|_| &self.member)
    }
}
