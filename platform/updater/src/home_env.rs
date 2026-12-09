use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

use crate::install::{ContainerRuntime, ImagePull};
use crate::{HostJob, HostLock};

pub const VALKEY_PASSWORD: &str = "VALKEY_PASSWORD";
pub const MQTT_PASSWORDS: [&str; 3] = [
    "MQTT_CORE_PASSWORD",
    "MQTT_ZIGBEE2MQTT_PASSWORD",
    "MQTT_MATTER_PASSWORD",
];
pub const MQTT_SERVICES: [&str; 4] = ["mosquitto", "zigbee2mqtt", "nemu-matter", "nemu-core"];

const ENV_FILE: &str = ".env";
const STACK_FILE: &str = "docker-compose.yml";

pub(crate) fn add_missing_passwords(controller_dir: &Path, keys: &[&str]) -> io::Result<bool> {
    let path = controller_dir.join(ENV_FILE);
    let env = match fs::read_to_string(&path) {
        Ok(env) => env,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    let mut added = String::new();
    for key in keys {
        if value_line(&env, key).is_none() {
            added.push_str(&format!("{key}={}\n", random_password()?));
        }
    }
    if added.is_empty() {
        return Ok(false);
    }
    let separator = if env.is_empty() || env.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .and_then(|mut file| write!(file, "{separator}{added}"))?;
    Ok(true)
}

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

pub(crate) fn add_mqtt_passwords(
    controller_dir: &Path,
    runtime: &dyn ContainerRuntime,
) -> Result<bool, String> {
    let Ok(_lock) = HostLock::try_acquire(controller_dir, HostJob::Update) else {
        return Ok(false);
    };
    if crate::install::maintenance_mode(controller_dir) {
        return Ok(false);
    }
    let stack = fs::read_to_string(controller_dir.join(STACK_FILE)).unwrap_or_default();
    if !MQTT_PASSWORDS.iter().all(|key| stack.contains(key)) {
        return Ok(false);
    }
    if !add_missing_passwords(controller_dir, &MQTT_PASSWORDS).map_err(|error| error.to_string())? {
        return Ok(false);
    }
    for service in MQTT_SERVICES {
        runtime.recreate(service, "", ImagePull::Never)?;
    }
    Ok(true)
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
    use crate::test_support::{TempHome, World, seed_home};

    const STACK_WITH_MQTT_USERS: &str = "services:\n  mosquitto:\n    environment:\n      MQTT_CORE_PASSWORD: ${MQTT_CORE_PASSWORD:-}\n      MQTT_ZIGBEE2MQTT_PASSWORD: ${MQTT_ZIGBEE2MQTT_PASSWORD:-}\n      MQTT_MATTER_PASSWORD: ${MQTT_MATTER_PASSWORD:-}\n";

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
    fn missing_passwords_are_added_once_and_existing_ones_kept() {
        let home = TempHome::new();
        fs::write(
            home.path().join(".env"),
            "POSTGRES_PASSWORD=pg\nMQTT_CORE_PASSWORD=kept\nTZ=UTC",
        )
        .unwrap();

        assert!(add_missing_passwords(home.path(), &MQTT_PASSWORDS).unwrap());
        let first = env(home.path());
        assert!(!add_missing_passwords(home.path(), &MQTT_PASSWORDS).unwrap());

        assert_eq!(env(home.path()), first);
        assert!(
            first.starts_with("POSTGRES_PASSWORD=pg\nMQTT_CORE_PASSWORD=kept\nTZ=UTC\n"),
            "{first}"
        );
        let zigbee = assert_password(&first, "MQTT_ZIGBEE2MQTT_PASSWORD");
        let matter = assert_password(&first, "MQTT_MATTER_PASSWORD");
        assert_ne!(zigbee, matter);
    }

    #[test]
    fn a_controller_without_an_env_file_gets_no_passwords() {
        let home = TempHome::new();

        assert!(!add_missing_passwords(home.path(), &MQTT_PASSWORDS).unwrap());
        assert!(!home.path().join(".env").exists());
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

    #[test]
    fn a_home_an_earlier_updater_brought_to_this_stack_gets_mqtt_passwords_and_new_mqtt_services() {
        let home = TempHome::new();
        seed_home(home.path());
        fs::write(
            home.path().join("docker-compose.yml"),
            STACK_WITH_MQTT_USERS,
        )
        .unwrap();
        let world = World::new(home.path());

        assert!(add_mqtt_passwords(home.path(), &world).unwrap());

        let added = env(home.path());
        for key in MQTT_PASSWORDS {
            assert_password(&added, key);
        }
        assert_eq!(world.recreated_services(), MQTT_SERVICES);

        assert!(!add_mqtt_passwords(home.path(), &world).unwrap());
        assert_eq!(env(home.path()), added);
        assert_eq!(world.recreated_services(), MQTT_SERVICES);
    }

    #[test]
    fn the_updaters_first_hourly_tick_gives_the_mqtt_services_their_passwords() {
        let home = TempHome::new();
        seed_home(home.path());
        fs::write(
            home.path().join("docker-compose.yml"),
            STACK_WITH_MQTT_USERS,
        )
        .unwrap();
        let daemon = crate::test_support::FakeDaemon::reader(home.path());

        daemon.hourly();

        for key in MQTT_PASSWORDS {
            assert_password(&env(home.path()), key);
        }
        assert_eq!(daemon.world.recreated_services(), MQTT_SERVICES);
    }

    #[test]
    fn a_stack_without_mqtt_users_is_left_alone() {
        let home = TempHome::new();
        seed_home(home.path());
        let before = env(home.path());
        let world = World::new(home.path());

        assert!(!add_mqtt_passwords(home.path(), &world).unwrap());

        assert_eq!(env(home.path()), before);
        assert!(world.recreated_services().is_empty());
    }

    #[test]
    fn mqtt_passwords_wait_while_another_host_job_runs() {
        let home = TempHome::new();
        seed_home(home.path());
        fs::write(
            home.path().join("docker-compose.yml"),
            STACK_WITH_MQTT_USERS,
        )
        .unwrap();
        let world = World::new(home.path());
        let before = env(home.path());

        let backup = crate::HostLock::acquire(home.path(), crate::HostJob::Backup).unwrap();
        assert!(!add_mqtt_passwords(home.path(), &world).unwrap());
        assert_eq!(env(home.path()), before);
        drop(backup);

        crate::install::set_maintenance(home.path(), true).unwrap();
        assert!(!add_mqtt_passwords(home.path(), &world).unwrap());
        assert_eq!(env(home.path()), before);
        assert!(world.recreated_services().is_empty());
    }
}
