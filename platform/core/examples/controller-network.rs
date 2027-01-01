use std::env;
use std::io::Read;
use std::path::Path;
use std::time::Duration;

use nemu_home::controller_network::{
    ControllerNetwork, NetworkFailure, TrialState, WifiCredentials, WifiPassword,
};
use serde_json::{Value, json};

#[path = "../src/network_manager.rs"]
mod network_manager;

const USAGE: &str = "controller-network read|list|forget|join SSID keep|leave SECONDS
join reads the password from stdin. An empty stdin means no password.";

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), String> {
    let socket = env::var("NEMU_SYSTEM_BUS_SOCKET").map_err(|error| error.to_string())?;
    let network = network_manager::NetworkManager::new(Path::new(&socket));
    let arguments: Vec<String> = env::args().skip(1).collect();
    let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
    let answer = match arguments.as_slice() {
        ["read"] => read(&network).await?,
        ["list"] => json!(network.wifi_networks().await.map_err(failed)?),
        ["forget"] => {
            network.forget_wifi().await.map_err(failed)?;
            read(&network).await?
        }
        ["join", ssid, then @ ("keep" | "leave"), seconds] => {
            let seconds = seconds.parse().map_err(|_| USAGE)?;
            let confirmed_within = Duration::from_secs(seconds);
            join(&network, ssid, *then == "keep", confirmed_within).await?
        }
        _ => return Err(USAGE.to_string()),
    };
    println!("{answer}");
    Ok(())
}

async fn read(network: &impl ControllerNetwork) -> Result<Value, String> {
    let host = network.read().await.map_err(failed)?;
    Ok(json!({ "connections": host.connections, "savedWifi": host.saved_wifi }))
}

async fn join(
    network: &impl ControllerNetwork,
    ssid: &str,
    keep: bool,
    confirmed_within: Duration,
) -> Result<Value, String> {
    let mut password = String::new();
    std::io::stdin()
        .read_to_string(&mut password)
        .map_err(|error| error.to_string())?;
    let password: Option<WifiPassword> = match password.as_str() {
        "" => None,
        given => Some(serde_json::from_value(json!(given)).map_err(|error| error.to_string())?),
    };
    let credentials =
        WifiCredentials::parse(ssid.to_string(), password).map_err(|error| error.code)?;

    let trial = network
        .start_trial(Duration::from_secs(90))
        .await
        .map_err(failed)?;
    if let Err(reason) = trial.join(&credentials).await {
        trial.undo().await.map_err(failed)?;
        let state = state(trial.state().await.map_err(failed)?);
        return Ok(json!({ "reason": reason, "state": state }));
    }
    trial.undo_after(confirmed_within).await.map_err(failed)?;
    if keep {
        trial.keep().await.map_err(failed)?;
    }
    Ok(json!({
        "connected": trial.is_connected().await.map_err(failed)?,
        "state": state(trial.state().await.map_err(failed)?),
    }))
}

fn state(state: TrialState) -> Value {
    match state {
        TrialState::Running { left } => json!({ "secondsLeft": left.as_secs() }),
        TrialState::Kept => json!("kept"),
        TrialState::Undone => json!("undone"),
    }
}

fn failed(failure: NetworkFailure) -> String {
    format!("{failure:?}")
}
