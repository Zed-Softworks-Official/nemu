use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

pub const MQTT_PASSWORDS: [&str; 3] = [
    "MQTT_CORE_PASSWORD",
    "MQTT_ZIGBEE2MQTT_PASSWORD",
    "MQTT_MATTER_PASSWORD",
];
pub const MQTT_SERVICES: [&str; 4] = ["mosquitto", "zigbee2mqtt", "nemu-matter", "nemu-core"];

const ENV_FILE: &str = ".env";

pub fn renew_passwords(controller_dir: &Path, keys: &[&str]) -> io::Result<()> {
    let path = controller_dir.join(ENV_FILE);
    let env = match fs::read_to_string(&path) {
        Ok(env) => env,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let mut renewed = String::new();
    for line in env.lines() {
        match keys.iter().find(|key| value_line(line, key).is_some()) {
            Some(key) => renewed.push_str(&format!("{key}={}\n", random_password()?)),
            None => {
                renewed.push_str(line);
                renewed.push('\n');
            }
        }
    }
    for key in keys {
        if value_line(&env, key).is_none() {
            renewed.push_str(&format!("{key}={}\n", random_password()?));
        }
    }
    let staged = path.with_extension("next");
    let permissions = fs::metadata(&path)?.permissions();
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&staged)?;
    file.write_all(renewed.as_bytes())?;
    file.set_permissions(permissions)?;
    file.sync_all()?;
    fs::rename(&staged, &path)
}

pub(crate) fn value(controller_dir: &Path, key: &str) -> io::Result<Option<String>> {
    let env = match fs::read_to_string(controller_dir.join(ENV_FILE)) {
        Ok(env) => env,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    Ok(value_line(&env, key)
        .map(|value| value.trim().trim_matches(['"', '\'']).to_string())
        .filter(|value| !value.is_empty()))
}

fn value_line<'a>(env: &'a str, key: &str) -> Option<&'a str> {
    env.lines()
        .find_map(|line| line.strip_prefix(key)?.strip_prefix('='))
}

fn random_password() -> io::Result<String> {
    let mut random = [0u8; 24];
    fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
    Ok(random.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    use super::*;
    use crate::test_support::TempHome;

    fn env(home: &Path) -> String {
        fs::read_to_string(home.join(".env")).unwrap()
    }

    fn value(env: &str, key: &str) -> Option<String> {
        env.lines()
            .find_map(|line| line.strip_prefix(&format!("{key}=")))
            .map(str::to_string)
    }

    fn assert_password(env: &str, key: &str) -> String {
        let password = value(env, key).unwrap_or_else(|| panic!("no {key}: {env}"));
        assert_eq!(password.len(), 48, "{env}");
        assert!(
            password.bytes().all(|byte| byte.is_ascii_hexdigit()),
            "{env}"
        );
        password
    }

    #[test]
    fn renewing_replaces_every_password_and_keeps_the_rest_of_the_file() {
        let home = TempHome::new();
        let path = home.path().join(".env");
        fs::write(
            &path,
            "POSTGRES_PASSWORD=pg\nMQTT_CORE_PASSWORD=old-core\nMQTT_MATTER_PASSWORD=old-matter\nTZ=UTC\n",
        )
        .unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();

        renew_passwords(home.path(), &MQTT_PASSWORDS).unwrap();

        let renewed = env(home.path());
        let core = assert_password(&renewed, "MQTT_CORE_PASSWORD");
        let zigbee = assert_password(&renewed, "MQTT_ZIGBEE2MQTT_PASSWORD");
        let matter = assert_password(&renewed, "MQTT_MATTER_PASSWORD");
        assert!(core != zigbee && zigbee != matter && core != matter);
        assert_eq!(value(&renewed, "POSTGRES_PASSWORD").as_deref(), Some("pg"));
        assert_eq!(value(&renewed, "TZ").as_deref(), Some("UTC"));
        assert_eq!(renewed.lines().count(), 5, "{renewed}");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        renew_passwords(home.path(), &MQTT_PASSWORDS).unwrap();
        assert_ne!(
            value(&env(home.path()), "MQTT_CORE_PASSWORD").as_deref(),
            Some(core.as_str())
        );
    }
}
