use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;

use super::{ZigbeeCoordinator, follow_zigbee_coordinator, zigbee_coordinator};
use crate::fakes::FakeRuntime;
use crate::install::ServiceContainer;
use crate::test_support::TempHome;
use crate::{HostJob, HostLock};

const STICK: &str = "usb-ITEAD_SONOFF_Zigbee_3.0_USB_Dongle_Plus_V2_20240122184111-if00";
const REPLACEMENT: &str = "usb-ITEAD_SONOFF_Zigbee_3.0_USB_Dongle_Plus_V2_20251105093000-if00";
const CONSOLE: &str = "usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0";
const LONG_AGO: u64 = 1;

struct Home {
    dir: TempHome,
    runtime: FakeRuntime,
}

impl Home {
    fn new() -> Self {
        let home = Self {
            dir: TempHome::new(),
            runtime: FakeRuntime::new(),
        };
        fs::create_dir_all(home.path("dev")).unwrap();
        home.container_started(LONG_AGO, &[]);
        home
    }

    fn path(&self, relative: &str) -> PathBuf {
        self.dir.path().canonicalize().unwrap().join(relative)
    }

    fn plug_in(&self, name: &str, kernel_name: &str) {
        let by_id = self.path("dev/serial/by-id");
        fs::create_dir_all(&by_id).unwrap();
        fs::write(self.path("dev").join(kernel_name), "").unwrap();
        symlink(format!("../../{kernel_name}"), by_id.join(name)).unwrap();
    }

    fn unplug(&self, name: &str) {
        let link = self.path("dev/serial/by-id").join(name);
        fs::remove_file(link.canonicalize().unwrap()).unwrap();
        fs::remove_file(link).unwrap();
    }

    fn container_started(&self, started_at_nanos: u64, devices: &[(PathBuf, PathBuf)]) {
        self.runtime.has_container(Some(ServiceContainer {
            devices: devices.to_vec(),
            started_at_nanos,
        }));
    }

    fn follow(&self) -> usize {
        let before = self.runtime.log().len();
        follow_zigbee_coordinator(
            self.dir.path(),
            &self.path("dev/serial/by-id"),
            &self.runtime,
        )
        .unwrap();
        let calls = self.runtime.log().split_off(before);
        assert!(
            calls.iter().all(|call| call == "recreate zigbee2mqtt"),
            "{calls:?}"
        );
        calls.len()
    }

    fn status(&self) -> Option<ZigbeeCoordinator> {
        zigbee_coordinator(self.dir.path(), &self.path("dev/serial/by-id"))
    }

    fn mapping(&self) -> Option<String> {
        fs::read_to_string(self.path("docker-compose.override.yml")).ok()
    }

    fn by_id(&self, name: &str) -> PathBuf {
        self.path("dev/serial/by-id").join(name)
    }

    fn assert_maps(&self, source: PathBuf, kernel_name: &str) {
        let mapping = self.mapping().expect("a mapping");
        let kernel_path = self.path("dev").join(kernel_name);
        for line in [
            format!("      - source: {source:?}\n        target: {kernel_path:?}\n"),
            format!("      ZIGBEE2MQTT_CONFIG_SERIAL_PORT: {kernel_path:?}\n"),
            "      - /run/udev:/run/udev:ro\n".to_string(),
        ] {
            assert!(mapping.contains(&line), "{line} is not in {mapping}");
        }
        self.container_started(u64::MAX, &[(source, kernel_path)]);
    }
}

#[test]
fn a_home_without_a_coordinator_maps_none_and_says_so() {
    let home = Home::new();

    assert_eq!(home.follow(), 0);
    assert_eq!(home.mapping(), None);
    assert_eq!(home.status(), Some(ZigbeeCoordinator::NotFound));
}

#[test]
fn a_coordinator_that_arrives_later_is_mapped_and_zigbee_recreated_once() {
    let home = Home::new();
    home.follow();

    home.plug_in(STICK, "ttyACM0");

    assert_eq!(home.status(), Some(ZigbeeCoordinator::Found));
    assert_eq!(home.follow(), 1);
    home.assert_maps(home.by_id(STICK), "ttyACM0");
    assert_eq!(home.follow(), 0);
    assert_eq!(home.follow(), 0);
}

#[test]
fn a_new_kernel_name_moves_the_mapping() {
    let home = Home::new();
    home.plug_in(STICK, "ttyACM0");
    home.follow();
    home.assert_maps(home.by_id(STICK), "ttyACM0");

    home.unplug(STICK);
    home.plug_in(STICK, "ttyACM1");

    assert_eq!(home.follow(), 1);
    home.assert_maps(home.by_id(STICK), "ttyACM1");
    assert_eq!(home.follow(), 0);
}

#[test]
fn a_coordinator_back_under_the_same_name_is_given_to_zigbee_again() {
    let home = Home::new();
    home.plug_in(STICK, "ttyACM0");
    home.follow();
    home.assert_maps(home.by_id(STICK), "ttyACM0");
    let devices = [(home.by_id(STICK), home.path("dev/ttyACM0"))];

    home.unplug(STICK);
    std::thread::sleep(std::time::Duration::from_millis(20));
    home.plug_in(STICK, "ttyACM0");
    home.container_started(LONG_AGO, &devices);

    assert_eq!(home.follow(), 1);
    assert_eq!(home.follow(), 0, "a clock set back does not repeat it");
}

#[test]
fn a_container_that_started_with_the_coordinator_is_left_running() {
    let home = Home::new();
    home.plug_in(STICK, "ttyACM0");
    home.container_started(u64::MAX, &[(home.by_id(STICK), home.path("dev/ttyACM0"))]);

    assert_eq!(home.follow(), 0);
}

#[test]
fn an_unplugged_coordinator_is_unmapped_so_zigbee_can_still_be_recreated() {
    let home = Home::new();
    home.plug_in(STICK, "ttyACM0");
    home.follow();

    home.unplug(STICK);

    assert_eq!(home.follow(), 0);
    assert_eq!(home.mapping(), None);
    assert_eq!(home.status(), Some(ZigbeeCoordinator::NotFound));
}

#[test]
fn another_coordinator_replaces_the_first() {
    let home = Home::new();
    home.plug_in(STICK, "ttyACM0");
    home.follow();

    home.unplug(STICK);
    home.follow();
    home.plug_in(REPLACEMENT, "ttyACM0");

    assert_eq!(home.follow(), 1);
    home.assert_maps(home.by_id(REPLACEMENT), "ttyACM0");
}

#[test]
fn two_candidates_map_none_until_one_is_unplugged() {
    let home = Home::new();
    home.plug_in(CONSOLE, "ttyUSB0");
    home.plug_in(STICK, "ttyACM0");

    assert_eq!(home.follow(), 0);
    assert_eq!(home.mapping(), None);
    assert_eq!(home.status(), Some(ZigbeeCoordinator::Unclear));

    home.unplug(CONSOLE);
    assert_eq!(home.follow(), 1);
    home.assert_maps(home.by_id(STICK), "ttyACM0");
}

#[test]
fn another_serial_device_never_takes_the_coordinators_place() {
    let home = Home::new();
    home.plug_in(STICK, "ttyACM0");
    home.follow();
    home.assert_maps(home.by_id(STICK), "ttyACM0");

    home.plug_in(CONSOLE, "ttyUSB0");
    assert_eq!(home.follow(), 0);
    assert_eq!(home.status(), Some(ZigbeeCoordinator::Found));

    home.unplug(STICK);
    assert_eq!(home.follow(), 0);
    assert_eq!(home.mapping(), None);
    assert_eq!(home.status(), Some(ZigbeeCoordinator::Unclear));

    home.plug_in(REPLACEMENT, "ttyACM1");
    assert_eq!(home.follow(), 1);
    home.assert_maps(home.by_id(REPLACEMENT), "ttyACM1");
}

#[test]
fn unplugging_everything_lets_a_passed_over_device_be_chosen() {
    let home = Home::new();
    home.plug_in(STICK, "ttyACM0");
    home.follow();
    home.plug_in(REPLACEMENT, "ttyACM1");
    home.follow();
    home.unplug(STICK);
    home.follow();
    assert_eq!(home.status(), Some(ZigbeeCoordinator::Unclear));

    home.unplug(REPLACEMENT);
    home.follow();
    home.plug_in(REPLACEMENT, "ttyACM0");

    assert_eq!(home.follow(), 1);
    home.assert_maps(home.by_id(REPLACEMENT), "ttyACM0");
}

#[test]
fn a_pinned_path_is_mapped_whatever_else_is_attached() {
    let home = Home::new();
    let pinned = home.path("dev/ttyAMA0");
    fs::write(
        home.path(".env"),
        format!("TZ=UTC\nNEMU_ZIGBEE_DEVICE={}\n", pinned.display()),
    )
    .unwrap();
    home.plug_in(STICK, "ttyACM0");

    assert_eq!(home.follow(), 0);
    assert_eq!(home.mapping(), None);
    assert_eq!(home.status(), Some(ZigbeeCoordinator::NotFound));

    fs::write(&pinned, "").unwrap();
    assert_eq!(home.follow(), 1);
    home.assert_maps(pinned, "ttyAMA0");
    assert_eq!(home.follow(), 0);
    assert_eq!(home.status(), Some(ZigbeeCoordinator::Found));
}

#[test]
fn an_override_written_by_hand_is_left_alone() {
    let home = Home::new();
    let by_hand = "services:\n  zigbee2mqtt:\n    devices:\n      - /dev/ttyAMA0:/dev/ttyACM0\n";
    fs::write(home.path("docker-compose.override.yml"), by_hand).unwrap();
    home.plug_in(STICK, "ttyACM0");

    assert_eq!(home.follow(), 0);
    assert_eq!(home.mapping().as_deref(), Some(by_hand));
    assert_eq!(home.status(), None);
}

#[test]
fn a_network_coordinator_is_not_replaced_by_a_usb_device() {
    let home = Home::new();
    fs::create_dir_all(home.path("zigbee2mqtt")).unwrap();
    fs::write(
        home.path("zigbee2mqtt/configuration.yaml"),
        "mqtt:\n  server: mqtt://mosquitto:1883\nserial:\n  port: tcp://192.168.1.20:6638\n",
    )
    .unwrap();
    home.plug_in(CONSOLE, "ttyUSB0");

    assert_eq!(home.follow(), 0);
    assert_eq!(home.mapping(), None);
    assert_eq!(home.status(), None);
}

#[test]
fn a_running_update_backup_or_restore_is_not_disturbed() {
    let home = Home::new();
    home.plug_in(STICK, "ttyACM0");

    for job in [
        HostJob::Update,
        HostJob::OsUpdate,
        HostJob::Backup,
        HostJob::Restore,
    ] {
        let _held = HostLock::acquire(home.dir.path(), job).unwrap();
        assert_eq!(home.follow(), 0);
        assert_eq!(home.mapping(), None);
    }
    crate::set_maintenance_flag(home.dir.path(), true).unwrap();
    assert_eq!(home.follow(), 0);
    assert_eq!(home.mapping(), None);

    crate::set_maintenance_flag(home.dir.path(), false).unwrap();
    assert_eq!(home.follow(), 1);
}

#[test]
fn a_recreate_that_failed_is_tried_again() {
    let home = Home::new();
    home.plug_in(STICK, "ttyACM0");
    home.runtime.fail_next("recreate zigbee2mqtt");

    let by_id = home.path("dev/serial/by-id");
    follow_zigbee_coordinator(home.dir.path(), &by_id, &home.runtime).unwrap_err();

    assert_eq!(home.follow(), 1);
    assert_eq!(home.follow(), 0);
}

#[test]
fn a_stack_that_has_not_started_gets_the_mapping_but_no_container() {
    let home = Home::new();
    home.runtime.has_container(None);
    home.plug_in(STICK, "ttyACM0");

    assert_eq!(home.follow(), 0);
    home.assert_maps(home.by_id(STICK), "ttyACM0");

    home.container_started(u64::MAX, &[]);
    assert_eq!(home.follow(), 1, "the stack started without the mapping");
}
