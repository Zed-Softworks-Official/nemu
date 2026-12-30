use std::fmt;

use nemu_home::devices::Protocol;

#[derive(Debug, Clone)]
pub struct BridgeConfig {
    pub protocol: Protocol,
    pub base_topic: String,
}

#[derive(Debug, Clone)]
pub struct MqttConfig {
    pub host: String,
    pub port: u16,
    pub client_id: String,
    pub credentials: Option<MqttCredentials>,
    pub bridges: Vec<BridgeConfig>,
}

#[derive(Clone, PartialEq, Eq)]
pub struct MqttCredentials {
    pub username: String,
    pub password: String,
}

impl MqttCredentials {
    pub fn from_values(username: Option<String>, password: Option<String>) -> Option<Self> {
        let username = username.filter(|value| !value.is_empty())?;
        let password = password.filter(|value| !value.is_empty())?;
        Some(Self { username, password })
    }
}

impl fmt::Debug for MqttCredentials {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("MqttCredentials")
            .field("username", &self.username)
            .field("password", &"[redacted]")
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_need_a_username_and_a_password() {
        let login = |user: Option<&str>, password: Option<&str>| {
            MqttCredentials::from_values(user.map(String::from), password.map(String::from))
        };

        assert_eq!(
            login(Some("nemu-core"), Some("s3cret")),
            Some(MqttCredentials {
                username: "nemu-core".into(),
                password: "s3cret".into(),
            })
        );
        assert_eq!(login(None, Some("s3cret")), None);
        assert_eq!(login(Some("nemu-core"), None), None);
        assert_eq!(login(Some(""), Some("s3cret")), None);
        assert_eq!(login(Some("nemu-core"), Some("")), None);
    }

    #[test]
    fn a_debug_print_of_the_config_leaves_the_password_out() {
        let config = MqttConfig {
            host: "127.0.0.1".into(),
            port: 1883,
            client_id: "nemu-core".into(),
            credentials: MqttCredentials::from_values(
                Some("nemu-core".into()),
                Some("s3cret-password".into()),
            ),
            bridges: Vec::new(),
        };

        let printed = format!("{config:?}");

        assert!(printed.contains("nemu-core"), "{printed}");
        assert!(!printed.contains("s3cret-password"), "{printed}");
    }
}
