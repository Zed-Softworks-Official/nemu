use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::process::ExitCode;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::Serialize;
use serde::de::DeserializeOwned;

use updater::{
    ImageTag, PublishDecision, PublishError, PublishRequest, ReleaseRequest, decide, plan_publish,
    public_key_from_base64, signing_key_from_base64, verified_release_body,
};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match args[..] {
        ["decide"] => decision(),
        ["plan"] => plan(),
        ["verify", key] => verify(key, None),
        ["verify", key, version] => verify(key, Some(version)),
        _ => Err(
            "usage: publish-release <decide | plan | verify PUBLIC_KEY [PLATFORM_VERSION]>"
                .to_string(),
        ),
    };
    if let Err(error) = result {
        eprintln!("{error}");
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}

fn decision() -> Result<(), String> {
    let request: ReleaseRequest = read()?;
    write(&decide(&request).map_err(display_error)?)
}

fn plan() -> Result<(), String> {
    let encoded = std::env::var("NEMU_RELEASE_SIGNING_KEY")
        .map_err(|_| "NEMU_RELEASE_SIGNING_KEY is not set".to_string())?;
    let signing_key = signing_key_from_base64(&encoded).map_err(display_error)?;
    let request: PublishRequest = read()?;
    let plan = plan_publish(&request, &signing_key).map_err(display_error)?;
    write(&PlanOutput {
        decision: &plan.decision,
        signed_manifest: BASE64.encode(&plan.signed_manifest),
        channel_manifests: plan
            .channel_manifests
            .iter()
            .map(|(channel, bytes)| (channel.as_str(), BASE64.encode(bytes)))
            .collect(),
        version_tags: &plan.version_tags,
        pointer_tags: &plan.pointer_tags,
    })
}

fn verify(key: &str, expected_version: Option<&str>) -> Result<(), String> {
    let key = public_key_from_base64(key)
        .ok_or_else(|| "the public key is not a base64 ed25519 key".to_string())?;
    let mut bytes = Vec::new();
    io::stdin()
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    let body =
        verified_release_body(&bytes, &key, expected_version).map_err(|error| error.to_string())?;
    writeln!(io::stdout(), "{body}").map_err(|error| error.to_string())
}

fn read<T: DeserializeOwned>() -> Result<T, String> {
    serde_json::from_reader(io::stdin().lock())
        .map_err(|_| "the publish request could not be read".to_string())
}

fn write(output: &impl Serialize) -> Result<(), String> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, output)
        .map_err(|_| "the publish plan could not be written".to_string())?;
    writeln!(stdout).map_err(|_| "the publish plan could not be written".to_string())
}

fn display_error(error: PublishError) -> String {
    error.to_string()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PlanOutput<'a> {
    #[serde(flatten)]
    decision: &'a PublishDecision,
    signed_manifest: String,
    channel_manifests: BTreeMap<&'static str, String>,
    version_tags: &'a [ImageTag],
    pointer_tags: &'a [ImageTag],
}
