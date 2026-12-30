use std::collections::HashMap;

use serde::Deserialize;

use crate::host::Answer;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Container {
    pub(crate) instance: Option<String>,
    pub(crate) healthy: Answer,
}

impl Container {
    pub(crate) const DOWN: Self = Self {
        instance: None,
        healthy: Answer::No,
    };
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Inspected {
    state: State,
    config: Config,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct State {
    running: bool,
    paused: bool,
    restarting: bool,
    started_at: String,
    health: Option<Health>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Health {
    status: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Config {
    #[serde(default)]
    labels: HashMap<String, String>,
}

pub(crate) fn containers(inspect: &str) -> Result<HashMap<String, Container>, String> {
    let inspected: Vec<Inspected> = serde_json::from_str(inspect)
        .map_err(|error| format!("unreadable docker inspect output: {error}"))?;
    Ok(inspected
        .into_iter()
        .filter_map(|Inspected { state, config }| {
            let mut labels = config.labels;
            let one_off = labels
                .get("com.docker.compose.oneoff")
                .is_some_and(|value| value == "True");
            let service = labels.remove("com.docker.compose.service")?;
            (!one_off).then(|| (service, container(state)))
        })
        .collect())
}

fn container(state: State) -> Container {
    if !state.running || state.paused || state.restarting {
        return Container::DOWN;
    }
    Container {
        instance: Some(state.started_at),
        healthy: match state.health.as_ref().map(|health| health.status.as_str()) {
            Some("healthy") => Answer::Yes,
            Some("unhealthy") => Answer::No,
            _ => Answer::Unknown,
        },
    }
}

pub(crate) const UNIT_PROPERTIES: [&str; 4] = [
    "Id",
    "ActiveState",
    "MainPID",
    "ActiveEnterTimestampMonotonic",
];

pub(crate) fn units(show: &str) -> HashMap<String, Option<String>> {
    show.split("\n\n")
        .filter_map(|block| {
            let properties: HashMap<&str, &str> = block
                .lines()
                .filter_map(|line| line.split_once('='))
                .collect();
            let instance = match (
                properties.get("ActiveState"),
                properties.get("MainPID"),
                properties.get("ActiveEnterTimestampMonotonic"),
            ) {
                (Some(&("active" | "reloading")), Some(&pid), Some(&since)) if pid != "0" => {
                    Some(format!("{since}/{pid}"))
                }
                _ => None,
            };
            Some(((*properties.get("Id")?).to_string(), instance))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{Container, containers, units};
    use crate::host::Answer;

    const INSPECT: &str = include_str!("../testdata/docker-inspect.json");
    const SHOW: &str = include_str!("../testdata/systemctl-show.txt");

    #[test]
    fn a_running_container_is_identified_by_when_it_started() {
        let containers = containers(INSPECT).unwrap();

        assert_eq!(
            containers["zigbee2mqtt"],
            Container {
                instance: Some("2026-12-28T09:14:03.51820733Z".into()),
                healthy: Answer::Unknown,
            }
        );
        assert_eq!(
            containers["postgres"],
            Container {
                instance: Some("2026-12-20T18:02:11.904417305Z".into()),
                healthy: Answer::Yes,
            }
        );
    }

    #[test]
    fn a_stopped_paused_or_crash_looping_container_has_no_instance() {
        let containers = containers(INSPECT).unwrap();

        for service in ["valkey", "nemu-matter", "mosquitto"] {
            assert_eq!(containers[service], Container::DOWN, "{service}");
        }
    }

    #[test]
    fn a_container_from_compose_run_is_not_the_service() {
        assert!(!containers(INSPECT).unwrap().contains_key("nemu-core"));
    }

    #[test]
    fn a_running_containers_health_check_answers_for_it() {
        for (status, healthy) in [
            ("healthy", Answer::Yes),
            ("unhealthy", Answer::No),
            ("starting", Answer::Unknown),
        ] {
            let inspect = INSPECT.replace(
                "\"Status\": \"healthy\"",
                &format!("\"Status\": \"{status}\""),
            );
            assert_eq!(
                containers(&inspect).unwrap()["postgres"].healthy,
                healthy,
                "{status}"
            );
        }
    }

    #[test]
    fn output_that_is_not_inspect_json_is_an_error() {
        assert!(containers("Cannot connect to the Docker daemon").is_err());
        assert!(containers("[]").unwrap().is_empty());
    }

    #[test]
    fn only_an_active_unit_has_an_instance() {
        let units = units(SHOW);

        assert_eq!(
            units["nemu-updater.service"].as_deref(),
            Some("18446712/912")
        );
        assert_eq!(units["nemu-logs.service"], None, "waits to be restarted");
        assert_eq!(units["nemu-archiver.service"], None, "stopped");
        assert_eq!(units.len(), 3);
        assert!(super::units("").is_empty());
    }
}
