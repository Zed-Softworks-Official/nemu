use std::collections::BTreeMap;
use std::fmt::Display;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use ed25519_dalek::{SigningKey, VerifyingKey};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use updater::{
    OsBoardFiles, OsBuild, OsBundle, OsDecision, OsFacts, OsFile, OsPlanRequest, OsVersion,
    ReleaseChannel, decide_os, describe_file, parse_slot_hash, plan_os_publish,
    public_key_from_base64, signing_key_from_base64, test_os_manifests, test_release_manifest,
    verify_manifest, verify_os_channel_manifest, verify_os_cut,
};

const USAGE: &str = "usage: publish-os-release <decide | plan | test-source | verify PUBLIC_KEY os CHANNEL | verify PUBLIC_KEY os-cut OS_VERSION | verify PUBLIC_KEY release>";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match args[..] {
        ["decide"] => decide(),
        ["plan"] => plan(),
        ["test-source"] => test_source(),
        ["verify", key, ref wanted @ ..] => verify(key, wanted),
        _ => Err(USAGE.to_string()),
    };
    if let Err(error) = result {
        eprintln!("{error}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BuiltFiles {
    identity: PathBuf,
    bundle: PathBuf,
    bundle_hash: PathBuf,
    image: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PlanInput {
    facts: OsFacts,
    expected_version: OsVersion,
    expected_commit: String,
    files_url: String,
    builds: Vec<BuiltFiles>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PlanOutput<'a> {
    #[serde(flatten)]
    decision: &'a OsDecision,
    public_key: String,
    release_manifest: Option<String>,
    channel_manifests: BTreeMap<&'static str, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TestSourceInput {
    release_key: String,
    files_url: String,
    build: BuiltFiles,
    issued_at: u64,
    withdrawn: Vec<OsVersion>,
    releases: BTreeMap<String, PathBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TestSourceOutput {
    public_key: String,
    os_version: OsVersion,
    os_manifests: BTreeMap<&'static str, String>,
    release_manifests: BTreeMap<String, String>,
}

fn decide() -> Result<(), String> {
    let facts: OsFacts = read()?;
    write(&decide_os(&facts).map_err(text)?)
}

fn plan() -> Result<(), String> {
    let key = signing_key()?;
    let input: PlanInput = read()?;
    let builds = input
        .builds
        .iter()
        .map(|files| read_build(files, &input.files_url))
        .collect::<Result<_, _>>()?;
    let plan = plan_os_publish(
        &OsPlanRequest {
            facts: input.facts,
            expected_version: input.expected_version,
            expected_commit: input.expected_commit,
            builds,
        },
        &key,
    )
    .map_err(text)?;
    write(&PlanOutput {
        decision: &plan.decision,
        public_key: public_key(&key),
        release_manifest: plan.release_manifest.map(|bytes| BASE64.encode(bytes)),
        channel_manifests: plan
            .channel_manifests
            .iter()
            .map(|(channel, bytes)| (channel.as_str(), BASE64.encode(bytes)))
            .collect(),
    })
}

fn test_source() -> Result<(), String> {
    let key = signing_key()?;
    let input: TestSourceInput = read()?;
    let release_key = parse_public_key(&input.release_key)?;
    let build = read_build(&input.build, &input.files_url)?;
    let os = test_os_manifests(
        &build,
        &input.withdrawn,
        input.issued_at,
        &release_key,
        &key,
    )
    .map_err(text)?;
    let mut release_manifests = BTreeMap::new();
    for (channel, path) in input.releases {
        let live = std::fs::read(&path).map_err(in_file(&path))?;
        let resigned = test_release_manifest(&live, &release_key, &key).map_err(text)?;
        release_manifests.insert(channel, BASE64.encode(resigned));
    }
    write(&TestSourceOutput {
        public_key: public_key(&key),
        os_version: build.identity.os_version,
        os_manifests: os
            .iter()
            .map(|(channel, bytes)| (channel.as_str(), BASE64.encode(bytes)))
            .collect(),
        release_manifests,
    })
}

fn verify(key: &str, wanted: &[&str]) -> Result<(), String> {
    let key = parse_public_key(key)?;
    let mut bytes = Vec::new();
    io::stdin().read_to_end(&mut bytes).map_err(text)?;
    let for_channel =
        |channel| write(&verify_os_channel_manifest(&bytes, &key, channel).map_err(text)?);
    match *wanted {
        ["os", "canary"] => for_channel(ReleaseChannel::Canary),
        ["os", "stable"] => for_channel(ReleaseChannel::Stable),
        ["os-cut", version] => {
            let version = OsVersion::try_from(version.to_string())?;
            write(&verify_os_cut(&bytes, &key, version).map_err(text)?)
        }
        ["release"] => write(&verify_manifest(&bytes, &key).map_err(text)?),
        _ => Err(USAGE.to_string()),
    }
}

fn read_build(files: &BuiltFiles, files_url: &str) -> Result<OsBuild, String> {
    let identity = File::open(&files.identity).map_err(in_file(&files.identity))?;
    Ok(OsBuild {
        identity: serde_json::from_reader(identity).map_err(in_file(&files.identity))?,
        files: OsBoardFiles {
            bundle: OsBundle {
                file: hashed(&files.bundle, files_url)?,
                slot_hash: slot_hash(&files.bundle_hash)?,
            },
            image: hashed(&files.image, files_url)?,
        },
    })
}

fn slot_hash(path: &Path) -> Result<String, String> {
    let text = std::fs::read_to_string(path).map_err(in_file(path))?;
    parse_slot_hash(&text).map_err(in_file(path))
}

fn hashed(path: &Path, files_url: &str) -> Result<OsFile, String> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("{} is not a file name", path.display()))?;
    let file = File::open(path).map_err(in_file(path))?;
    describe_file(file, format!("{files_url}/{name}")).map_err(in_file(path))
}

fn signing_key() -> Result<SigningKey, String> {
    let encoded = std::env::var("NEMU_RELEASE_SIGNING_KEY")
        .map_err(|_| "NEMU_RELEASE_SIGNING_KEY is not set".to_string())?;
    signing_key_from_base64(&encoded).map_err(text)
}

fn public_key(key: &SigningKey) -> String {
    BASE64.encode(key.verifying_key().to_bytes())
}

fn parse_public_key(encoded: &str) -> Result<VerifyingKey, String> {
    public_key_from_base64(encoded)
        .ok_or_else(|| "the public key is not a base64 ed25519 key".to_string())
}

fn read<T: DeserializeOwned>() -> Result<T, String> {
    serde_json::from_reader(io::stdin().lock())
        .map_err(|error| format!("the request could not be read: {error}"))
}

fn write(output: &impl Serialize) -> Result<(), String> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, output).map_err(text)?;
    writeln!(stdout).map_err(text)
}

fn text(error: impl Display) -> String {
    error.to_string()
}

fn in_file<E: Display>(path: &Path) -> impl Fn(E) -> String {
    move |error| format!("{}: {error}", path.display())
}
