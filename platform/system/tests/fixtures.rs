use std::path::{Path, PathBuf};
use std::time::Duration;

use nemu_system::{
    BootTime, Celsius, Host, HostModel, HostReader, HostReadings, Memory, Unavailable,
};

fn fixture(name: &str) -> HostReader {
    HostReader::rooted_at(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("fixtures")
            .join(name),
    )
}

fn read(name: &str) -> HostReadings {
    fixture(name).readings()
}

#[test]
fn raspberry_pi_5_reports_memory_used_and_total() {
    assert_eq!(
        read("rpi5").memory.unwrap(),
        Memory {
            used_bytes: 1_262_252_032,
            total_bytes: 8_442_888_192,
        }
    );
}

#[test]
fn raspberry_pi_5_reports_host_and_core_uptime() {
    let readings = read("rpi5");
    assert_eq!(
        readings.host_uptime.unwrap(),
        Duration::from_millis(3_600_500)
    );
    assert_eq!(readings.core_uptime.unwrap(), Duration::from_secs(3_600));
}

#[test]
fn raspberry_pi_5_reports_its_device_tree_model() {
    assert_eq!(
        read("rpi5").model.unwrap(),
        HostModel::Model("Raspberry Pi 5 Model B Rev 1.0".into())
    );
}

#[test]
fn raspberry_pi_5_reports_its_cpu_temperature() {
    assert_eq!(read("rpi5").temperature.unwrap(), Celsius(51.85));
}

#[test]
fn the_time_since_start_names_the_kernels_boot_or_is_unavailable() {
    assert_eq!(
        fixture("rpi5").boot_time().unwrap(),
        BootTime {
            boot_id: uuid::uuid!("3c0f5b0e-9d0b-4c53-8d8e-1f4a2b7c6d5e"),
            uptime: Duration::from_millis(3_600_500),
        }
    );
    assert!(matches!(
        fixture("malformed").boot_time(),
        Err(Unavailable::Malformed { .. })
    ));
    assert!(matches!(
        fixture("amd64-thermal").boot_time(),
        Err(Unavailable::Missing { .. })
    ));
}

fn cpu_percent(name: &str) -> f64 {
    let earlier = read(&format!("{name}-earlier")).cpu.unwrap();
    read(name)
        .cpu
        .unwrap()
        .busy_percent_since(&earlier)
        .unwrap()
}

#[test]
fn raspberry_pi_5_reports_cpu_percent_between_two_samples() {
    assert_eq!(cpu_percent("rpi5"), 50.0);
}

#[test]
fn amd64_host_with_thermal_zones_reports_its_readings() {
    let readings = read("amd64-thermal");
    assert_eq!(cpu_percent("amd64-thermal"), 75.0);
    assert_eq!(readings.temperature.unwrap(), Celsius(64.5));
    assert_eq!(
        readings.memory.unwrap(),
        Memory {
            used_bytes: 12_521_032_704,
            total_bytes: 16_694_710_272,
        }
    );
    assert_eq!(readings.host_uptime.unwrap(), Duration::from_secs(86_400));
    assert_eq!(readings.core_uptime.unwrap(), Duration::from_secs(86_399));
    assert_eq!(
        readings.model.unwrap(),
        HostModel::Architecture("x86_64".into())
    );
}

#[test]
fn amd64_host_without_a_thermal_zone_reports_its_readings() {
    let readings = read("amd64-no-thermal");
    assert!((cpu_percent("amd64-no-thermal") - 0.6606).abs() < 0.0001);
    assert_eq!(
        readings.memory.unwrap(),
        Memory {
            used_bytes: 6_727_806_976,
            total_bytes: 66_510_053_376,
        }
    );
    assert_eq!(
        readings.host_uptime.unwrap(),
        Duration::from_millis(16_716_160)
    );
    assert_eq!(
        readings.core_uptime.unwrap(),
        Duration::from_millis(16_693_740)
    );
    assert_eq!(
        readings.model.unwrap(),
        HostModel::Architecture("x86_64".into())
    );
}

#[test]
fn a_missing_temperature_sensor_reads_as_unavailable() {
    assert!(matches!(
        read("amd64-no-thermal").temperature,
        Err(Unavailable::NoSensor)
    ));
}

#[test]
fn malformed_files_read_as_unavailable() {
    let readings = read("malformed");
    assert!(matches!(readings.cpu, Err(Unavailable::Malformed { .. })));
    assert!(matches!(
        read("malformed-earlier").cpu,
        Err(Unavailable::Malformed { .. })
    ));
    assert!(matches!(
        readings.temperature,
        Err(Unavailable::Malformed { .. })
    ));
    assert!(matches!(
        readings.memory,
        Err(Unavailable::Malformed { .. })
    ));
    assert!(matches!(
        readings.host_uptime,
        Err(Unavailable::Malformed { .. })
    ));
    assert!(matches!(
        readings.core_uptime,
        Err(Unavailable::Malformed { .. })
    ));
    assert!(matches!(readings.model, Err(Unavailable::Malformed { .. })));
}

#[test]
fn a_missing_root_reads_every_file_as_missing() {
    let readings = read("no-such-host");
    assert!(matches!(readings.cpu, Err(Unavailable::Missing { .. })));
    assert!(matches!(readings.temperature, Err(Unavailable::NoSensor)));
    assert!(matches!(readings.memory, Err(Unavailable::Missing { .. })));
    assert!(matches!(
        readings.host_uptime,
        Err(Unavailable::Missing { .. })
    ));
    assert!(matches!(
        readings.core_uptime,
        Err(Unavailable::Missing { .. })
    ));
    assert!(matches!(readings.model, Err(Unavailable::Missing { .. })));
}

#[test]
fn filesystem_usage_reports_total_used_and_free() {
    let usage = fixture("rpi5")
        .filesystem(Path::new(env!("CARGO_MANIFEST_DIR")))
        .unwrap();
    assert!(usage.total_bytes > 0);
    assert!(usage.used_bytes > 0);
    assert!(usage.free_bytes > 0);
    assert!(usage.used_bytes + usage.free_bytes <= usage.total_bytes);
}

#[test]
fn filesystem_usage_of_a_missing_path_is_unavailable() {
    assert!(matches!(
        fixture("rpi5").filesystem(Path::new("/no/such/home/data")),
        Err(Unavailable::Missing { .. })
    ));
}

#[test]
fn the_device_tree_model_is_read_from_firmware_mounted_elsewhere() {
    let firmware = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/rpi5/sys/firmware");
    let reader = fixture("amd64-no-thermal").with_firmware_at(firmware);
    assert_eq!(
        reader.readings().model.unwrap(),
        HostModel::Model("Raspberry Pi 5 Model B Rev 1.0".into())
    );
}

#[test]
fn amd64_host_with_only_k10temp_reports_its_hottest_cpu_sensor() {
    assert_eq!(read("amd64-k10temp").temperature.unwrap(), Celsius(66.5));
}

#[test]
fn amd64_host_with_only_coretemp_reports_its_hottest_core_or_package() {
    assert_eq!(read("amd64-coretemp").temperature.unwrap(), Celsius(61.0));
}

#[test]
fn k10temp_prefers_tdie_over_the_offset_tctl() {
    assert_eq!(
        read("amd64-k10temp-tdie").temperature.unwrap(),
        Celsius(48.0)
    );
}

#[test]
fn zenpower_host_reports_its_cpu_temperature() {
    assert_eq!(read("amd64-zenpower").temperature.unwrap(), Celsius(52.0));
}

#[test]
fn host_with_a_cpu_thermal_hwmon_reports_it() {
    assert_eq!(
        read("arm64-cpu-thermal-hwmon").temperature.unwrap(),
        Celsius(47.0)
    );
}
