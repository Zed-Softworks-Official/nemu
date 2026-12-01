use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, thiserror::Error)]
pub enum Unavailable {
    #[error("{} is missing", path.display())]
    Missing { path: PathBuf },
    #[error("{} could not be read: {source}", path.display())]
    Unreadable { path: PathBuf, source: io::Error },
    #[error("{} is malformed", path.display())]
    Malformed { path: PathBuf },
    #[error("the host has no CPU temperature sensor")]
    NoSensor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Memory {
    pub used_bytes: u64,
    pub total_bytes: u64,
}

/// One read of the host. An `Err` is an unavailable reading: callers show it as unavailable,
/// never as 0.
#[derive(Debug)]
pub struct HostReadings {
    pub memory: Result<Memory, Unavailable>,
    pub host_uptime: Result<Duration, Unavailable>,
    pub core_uptime: Result<Duration, Unavailable>,
    pub model: Result<HostModel, Unavailable>,
    pub temperature: Result<Celsius, Unavailable>,
    pub cpu: Result<CpuTimes, Unavailable>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CpuTimes {
    pub idle_ticks: u64,
    pub total_ticks: u64,
}

impl CpuTimes {
    /// `None` when no ticks passed between the samples or the counters went backwards.
    pub fn busy_percent_since(&self, earlier: &CpuTimes) -> Option<f64> {
        let total = self.total_ticks.checked_sub(earlier.total_ticks)?;
        let idle = self.idle_ticks.checked_sub(earlier.idle_ticks)?;
        let busy = total.checked_sub(idle)?;
        (total > 0).then(|| busy as f64 * 100.0 / total as f64)
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Celsius(pub f64);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostModel {
    Model(String),
    Architecture(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FilesystemUsage {
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub free_bytes: u64,
}

/// What `home` reads the host through, so its tests can swap in a fake host.
pub trait Host: Send + Sync {
    fn readings(&self) -> HostReadings;
    fn filesystem(&self, path: &Path) -> Result<FilesystemUsage, Unavailable>;
}

#[derive(Debug, Clone)]
pub struct HostReader {
    root: PathBuf,
    firmware: PathBuf,
}

impl HostReader {
    /// Reads `proc` and `sys` under `root`: `/` on a real host, a fixture folder in tests.
    pub fn rooted_at(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        Self {
            firmware: root.join("sys/firmware"),
            root,
        }
    }

    /// Reads the device-tree model from the host's `/sys/firmware` mounted at `firmware`.
    /// Docker masks `/sys/firmware` in a container, so it has to be mounted elsewhere.
    pub fn with_firmware_at(self, firmware: impl Into<PathBuf>) -> Self {
        Self {
            firmware: firmware.into(),
            ..self
        }
    }

    fn read(&self, relative: &str) -> Result<(PathBuf, String), Unavailable> {
        read_file(self.root.join(relative))
    }

    fn memory(&self) -> Result<Memory, Unavailable> {
        let (path, text) = self.read("proc/meminfo")?;
        let kib = |key: &str| {
            text.lines()
                .find_map(|line| line.strip_prefix(key)?.strip_prefix(':'))
                .and_then(|value| value.trim().strip_suffix("kB")?.trim().parse::<u64>().ok())
        };
        let total = kib("MemTotal").and_then(|total| total.checked_mul(1024));
        let available = kib("MemAvailable").and_then(|available| available.checked_mul(1024));
        match (total, available) {
            (Some(total_bytes), Some(available)) if available <= total_bytes => Ok(Memory {
                used_bytes: total_bytes - available,
                total_bytes,
            }),
            _ => Err(malformed(path)),
        }
    }

    fn host_uptime(&self) -> Result<Duration, Unavailable> {
        let (path, text) = self.read("proc/uptime")?;
        text.split_whitespace()
            .next()
            .and_then(parse_seconds)
            .ok_or_else(|| malformed(path))
    }

    fn core_uptime(&self) -> Result<Duration, Unavailable> {
        let host_uptime = self.host_uptime()?;
        let (path, text) = self.read("proc/self/stat")?;
        text.rsplit_once(')')
            .and_then(|(_, fields)| fields.split_whitespace().nth(STARTTIME_AFTER_COMM))
            .and_then(|ticks| ticks.parse::<u64>().ok())
            .and_then(|ticks| host_uptime.checked_sub(ticks_to_duration(ticks)))
            .ok_or_else(|| malformed(path))
    }

    fn model(&self) -> Result<HostModel, Unavailable> {
        let model = read_file(self.firmware.join("devicetree/base/model"))
            .ok()
            .map(|(_, text)| text.trim_end_matches('\0').trim().to_owned())
            .filter(|model| !model.is_empty());
        if let Some(model) = model {
            return Ok(HostModel::Model(model));
        }
        let (path, text) = self.read("proc/sys/kernel/arch")?;
        match text.trim() {
            "" => Err(malformed(path)),
            architecture => Ok(HostModel::Architecture(architecture.to_owned())),
        }
    }

    fn cpu(&self) -> Result<CpuTimes, Unavailable> {
        let (path, text) = self.read("proc/stat")?;
        let ticks: Option<Vec<u64>> = text
            .lines()
            .find_map(|line| line.strip_prefix("cpu "))
            .map(|fields| {
                fields
                    .split_whitespace()
                    .map(|field| field.parse().ok())
                    .collect()
            })
            .and_then(|ticks| ticks);
        match ticks.as_deref() {
            Some([user, nice, system, idle, iowait, irq, softirq, rest @ ..]) => {
                let steal = rest.first().copied().unwrap_or(0);
                let sum = |ticks: &[u64]| ticks.iter().fold(0u64, |sum, &t| sum.saturating_add(t));
                Ok(CpuTimes {
                    idle_ticks: sum(&[*idle, *iowait]),
                    total_ticks: sum(&[
                        *user, *nice, *system, *idle, *iowait, *irq, *softirq, steal,
                    ]),
                })
            }
            _ => Err(malformed(path)),
        }
    }

    /// The hottest CPU thermal zone, or, on a host without one, the hottest CPU hwmon sensor.
    fn temperature(&self) -> Result<Celsius, Unavailable> {
        match self.thermal_zone_temperature() {
            Err(Unavailable::NoSensor) => self.hwmon_temperature(),
            reading => reading,
        }
    }

    fn thermal_zone_temperature(&self) -> Result<Celsius, Unavailable> {
        let zones = self.entries(THERMAL_ZONES, |name| name.starts_with("thermal_zone"));
        hottest(
            zones
                .iter()
                .filter(|zone| {
                    self.read(&format!("{THERMAL_ZONES}/{zone}/type"))
                        .is_ok_and(|(_, kind)| is_cpu_zone(kind.trim()))
                })
                .map(|zone| self.millidegrees(&format!("{THERMAL_ZONES}/{zone}/temp"))),
        )
    }

    fn hwmon_temperature(&self) -> Result<Celsius, Unavailable> {
        let sensors = self.entries(HWMON, |name| name.starts_with("hwmon"));
        hottest(
            sensors
                .iter()
                .filter(|sensor| {
                    self.read(&format!("{HWMON}/{sensor}/name"))
                        .is_ok_and(|(_, name)| CPU_HWMON_DRIVERS.contains(&name.trim()))
                })
                .flat_map(|sensor| self.hwmon_inputs(&format!("{HWMON}/{sensor}")))
                .map(|input| self.millidegrees(&input)),
        )
    }

    /// A sensor's temperature inputs. When it reports `Tdie`, its `Tctl` is left out: some
    /// AMD parts offset `Tctl` above the real die temperature.
    fn hwmon_inputs(&self, dir: &str) -> Vec<String> {
        let label = |input: &str| {
            let name = input.trim_end_matches("_input");
            self.read(&format!("{dir}/{name}_label"))
                .map(|(_, label)| label.trim().to_owned())
                .ok()
        };
        let inputs = self.entries(dir, is_temperature_input);
        let has_tdie = inputs
            .iter()
            .any(|input| label(input).as_deref() == Some("Tdie"));
        inputs
            .into_iter()
            .filter(|input| !(has_tdie && label(input).as_deref() == Some("Tctl")))
            .map(|input| format!("{dir}/{input}"))
            .collect()
    }

    /// The sorted names in the directory at `relative` that `keep` accepts; none when it can't
    /// be listed.
    fn entries(&self, relative: &str, keep: impl Fn(&str) -> bool) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(self.root.join(relative))
            .into_iter()
            .flatten()
            .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
            .filter(|name| keep(name))
            .collect();
        names.sort();
        names
    }

    fn millidegrees(&self, relative: &str) -> Result<Celsius, Unavailable> {
        let (path, text) = self.read(relative)?;
        let millidegrees: i32 = text.trim().parse().map_err(|_| malformed(path))?;
        Ok(Celsius(f64::from(millidegrees) / 1000.0))
    }
}

/// `NoSensor` when there are no readings; otherwise the first failure if none succeeded.
fn hottest(
    readings: impl Iterator<Item = Result<Celsius, Unavailable>>,
) -> Result<Celsius, Unavailable> {
    let mut hottest: Option<Celsius> = None;
    let mut failure = None;
    for reading in readings {
        match reading {
            Ok(reading) => {
                hottest = Some(hottest.map_or(reading, |best| Celsius(best.0.max(reading.0))))
            }
            Err(error) => failure = failure.or(Some(error)),
        }
    }
    hottest.ok_or(failure.unwrap_or(Unavailable::NoSensor))
}

fn read_file(path: PathBuf) -> Result<(PathBuf, String), Unavailable> {
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok((path, text)),
        Err(source) if source.kind() == io::ErrorKind::NotFound => {
            Err(Unavailable::Missing { path })
        }
        Err(source) => Err(Unavailable::Unreadable { path, source }),
    }
}

const THERMAL_ZONES: &str = "sys/class/thermal";
const HWMON: &str = "sys/class/hwmon";
/// On-die CPU sensors for hosts that expose no CPU thermal zone: AMD (`k10temp` and the
/// out-of-tree `zenpower`), Intel (`coretemp`), and ARM boards (`cpu_thermal`).
const CPU_HWMON_DRIVERS: [&str; 4] = ["k10temp", "zenpower", "coretemp", "cpu_thermal"];

fn is_temperature_input(name: &str) -> bool {
    name.starts_with("temp") && name.ends_with("_input")
}

fn is_cpu_zone(kind: &str) -> bool {
    kind == "x86_pkg_temp" || kind.to_ascii_lowercase().contains("cpu")
}

const STARTTIME_AFTER_COMM: usize = 19;

fn parse_seconds(text: &str) -> Option<Duration> {
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    let fraction = format!("{fraction:0<9}");
    if fraction.len() > 9 || !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(Duration::new(whole.parse().ok()?, fraction.parse().ok()?))
}

fn ticks_to_duration(ticks: u64) -> Duration {
    // SAFETY: `sysconf` only reads a constant system configuration value.
    let per_second = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) })
        .ok()
        .filter(|&rate| rate > 0)
        .unwrap_or(100);
    Duration::from_secs(ticks / per_second)
        + Duration::from_nanos((ticks % per_second) * 1_000_000_000 / per_second)
}

fn malformed(path: PathBuf) -> Unavailable {
    Unavailable::Malformed { path }
}

impl Host for HostReader {
    fn readings(&self) -> HostReadings {
        HostReadings {
            memory: self.memory(),
            host_uptime: self.host_uptime(),
            core_uptime: self.core_uptime(),
            model: self.model(),
            temperature: self.temperature(),
            cpu: self.cpu(),
        }
    }

    #[allow(
        clippy::useless_conversion,
        reason = "statvfs field types are u64 on Linux but narrower on other targets"
    )]
    fn filesystem(&self, path: &Path) -> Result<FilesystemUsage, Unavailable> {
        let c_path = std::ffi::CString::new(path.as_os_str().as_encoded_bytes())
            .map_err(|_| malformed(path.to_owned()))?;
        // SAFETY: `statvfs` is a plain C struct of integers, so all-zero bytes are a valid value.
        let mut stat = unsafe { std::mem::zeroed::<libc::statvfs>() };
        // SAFETY: `c_path` is a NUL-terminated C string that outlives the call, and `stat` is a
        // valid, writable `statvfs`.
        if unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) } != 0 {
            let source = io::Error::last_os_error();
            let path = path.to_owned();
            return Err(if source.kind() == io::ErrorKind::NotFound {
                Unavailable::Missing { path }
            } else {
                Unavailable::Unreadable { path, source }
            });
        }
        let blocks = |count| u64::from(count).saturating_mul(u64::from(stat.f_frsize));
        Ok(FilesystemUsage {
            total_bytes: blocks(stat.f_blocks),
            used_bytes: blocks(stat.f_blocks.saturating_sub(stat.f_bfree)),
            free_bytes: blocks(stat.f_bavail),
        })
    }
}
