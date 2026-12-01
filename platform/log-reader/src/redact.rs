//! Redaction under the Support bundle rules (ADR-0026, ADR-0042).
//!
//! Every Service log line passes through [`redact`] before it leaves the Log
//! reader. A per-service rule handles each known log format first, then
//! generic patterns mask what any service might print. A line that a rule
//! recognises as carrying a payload but can't parse becomes
//! [`REDACTED_LINE`], so redaction fails closed.

use std::sync::LazyLock;

use regex::{Captures, Regex};

use crate::Service;

/// Replaces a whole line that can't be redacted safely.
pub const REDACTED_LINE: &str = "[redacted line]";

pub fn redact(service: Service, line: &str) -> String {
    let line = ANSI.replace_all(line, "");
    if line.trim().is_empty() {
        return line.into_owned();
    }
    service_rule(service, &line)
        .and_then(|line| generic(&line))
        .unwrap_or_else(|Unredactable| REDACTED_LINE.to_string())
}

/// A line a rule recognises as carrying a payload but can't parse.
struct Unredactable;

type Redacted = Result<String, Unredactable>;

fn service_rule(service: Service, line: &str) -> Redacted {
    match service {
        Service::Core => core(line),
        Service::Postgresql => postgresql(line),
        Service::MqttBroker => mqtt_broker(line),
        Service::Zigbee => zigbee(line),
        Service::Matter => matter(line),
        Service::Updater | Service::LogReader => Ok(line.to_string()),
    }
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("redaction pattern")
}

static ANSI: LazyLock<Regex> = LazyLock::new(|| regex(r"\x1b\[[0-9;]*[A-Za-z]"));

static SENSITIVE_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"\b(?:external_id|topic_id|topic|device_id|node_id|friendly_name|ieee_address|payload|state|network|ssid)=",
    )
});
static NEXT_FIELD: LazyLock<Regex> = LazyLock::new(|| regex(r" [A-Za-z_][\w.]*="));

fn core(line: &str) -> Redacted {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(field) = SENSITIVE_FIELD.find(rest) {
        out.push_str(&rest[..field.end()]);
        out.push_str("[redacted]");
        let value = &rest[field.end()..];
        let end = if let Some(quoted) = value.strip_prefix('"') {
            1 + closing_quote(quoted).ok_or(Unredactable)? + 1
        } else {
            NEXT_FIELD
                .find(value)
                .map_or(value.len(), |next| next.start())
        };
        rest = &value[end..];
    }
    out.push_str(rest);
    Ok(out)
}

fn closing_quote(text: &str) -> Option<usize> {
    let mut escaped = false;
    for (index, char) in text.char_indices() {
        match char {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            '"' => return Some(index),
            _ => {}
        }
    }
    None
}

static POSTGRES_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(\d{4}-\d{2}-\d{2} [\d:.]+ \S+ \[\d+\] (\w+):\s+)"));

/// Statements and row details carry Device state. A line without the prefix
/// continues a multi-line statement.
fn postgresql(line: &str) -> Redacted {
    let prefix = POSTGRES_PREFIX.captures(line).ok_or(Unredactable)?;
    match &prefix[2] {
        "DETAIL" | "STATEMENT" | "CONTEXT" | "QUERY" => Ok(format!("{}[redacted]", &prefix[1])),
        _ => Ok(line.to_string()),
    }
}

static MOSQUITTO_PUBLISH: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(\(d\d, q\d, r\d, m\d+, )'.*'(, \.\.\. \(\d+ bytes\)\))"));
static MOSQUITTO_USERNAME: LazyLock<Regex> = LazyLock::new(|| regex(r"\bu'[^']*'"));

fn mqtt_broker(line: &str) -> Redacted {
    let line = MOSQUITTO_USERNAME.replace_all(line, "u'[redacted]'");
    if !line.contains(" PUBLISH ") {
        return Ok(line.into_owned());
    }
    MOSQUITTO_PUBLISH
        .is_match(&line)
        .then(|| {
            MOSQUITTO_PUBLISH
                .replace(&line, "$1'[topic]'$2")
                .into_owned()
        })
        .ok_or(Unredactable)
}

static Z2M_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(\[[^\]]+\] \w+: \t?[\w:-]+: )(.*)$"));
static Z2M_PUBLISH: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^MQTT publish: topic '([^']*)', payload '.*'$"));
static Z2M_RECEIVED: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^Received MQTT message on '([^']*)' with data '.*'$"));
static Z2M_DEVICE_ROW: LazyLock<Regex> = LazyLock::new(|| regex(r"^.+ \(0x[0-9a-fA-F]{16}\): "));
static QUOTED: LazyLock<Regex> = LazyLock::new(|| regex(r"'[^']*'"));

/// Zigbee2MQTT quotes friendly names, topics and payloads.
fn zigbee(line: &str) -> Redacted {
    let Some(parts) = Z2M_PREFIX.captures(line) else {
        return Ok(line.to_string());
    };
    let (prefix, message) = (&parts[1], &parts[2]);
    let message = if message.starts_with("MQTT publish: ") {
        Z2M_PUBLISH.captures(message).map(|publish| {
            format!(
                "MQTT publish: topic '{}', payload [payload]",
                device_topic(&publish[1])
            )
        })
    } else if message.starts_with("Received MQTT message ") {
        Z2M_RECEIVED.captures(message).map(|received| {
            format!(
                "Received MQTT message on '{}' with data [payload]",
                device_topic(&received[1])
            )
        })
    } else {
        let message = Z2M_DEVICE_ROW.replace(message, "[device] ([ieee]): ");
        Some(QUOTED.replace_all(&message, "'[redacted]'").into_owned())
    };
    message
        .map(|message| format!("{prefix}{message}"))
        .ok_or(Unredactable)
}

fn device_topic(topic: &str) -> String {
    match topic.split_once('/') {
        Some((_, rest)) if rest.starts_with("bridge/") => topic.to_string(),
        Some((base, _)) => format!("{base}/[device]"),
        None => topic.to_string(),
    }
}

static MATTER_ADAPTER: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+\w+ "));
static MATTER_DEVICE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"\b(set on|unknown device|handling) (?:([\w-]+)/)?\S+"));
static MATTER_JS: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^\d{4}-\d{2}-\d{2} [\d:.]+ \w+\s+\S+\s+"));
static MATTER_JS_VALUE: LazyLock<Regex> = LazyLock::new(|| regex(r" = .*$"));

/// A line in neither format continues a multi-line structure, which may hold
/// Device state.
fn matter(line: &str) -> Redacted {
    if MATTER_ADAPTER.is_match(line) {
        let line = core(line)?;
        return Ok(MATTER_DEVICE
            .replace_all(&line, |found: &Captures| match found.get(2) {
                Some(base) => format!("{} {}/[device]", &found[1], base.as_str()),
                None => format!("{} [device]", &found[1]),
            })
            .into_owned());
    }
    MATTER_JS
        .is_match(line)
        .then(|| MATTER_JS_VALUE.replace(line, " = [redacted]").into_owned())
        .ok_or(Unredactable)
}

static PRIVATE_KEY: LazyLock<Regex> = LazyLock::new(|| regex(r"PRIVATE KEY"));
static URL_USERINFO: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?i)\b([a-z][a-z0-9+.-]*://)[^/\s@]+@"));
static CREDENTIAL: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r#"(?i)\b([\w.-]*(?:key|token|secret|password|passwd|pwd|credentials?|authorization|cookie))(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|\[[^\]]*\]|(?:bearer|basic)\s+\S+|[^\s&,;]+)"#,
    )
});
static IEEE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)\b0x[0-9a-f]{16}\b"));
static EUI64: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)\b(?:[0-9a-f]{2}:){7}[0-9a-f]{2}\b"));
static MAC: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b"));
/// A Matter operational instance name: compressed fabric ID, then node ID.
static MATTER_INSTANCE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?i)\b[0-9a-f]{16}-[0-9a-f]{16}\b"));
static MATTER_PEER: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)@\d+:(?:0x)?[0-9a-f]+\b"));
static MATTER_NODE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?i)\b(node(?:[ _-]?id)?)(\s*[=:]\s*|\s+)(?:0x[0-9a-f]+|\d+)\b"));

fn generic(line: &str) -> Redacted {
    if PRIVATE_KEY.is_match(line) {
        return Err(Unredactable);
    }
    let line = URL_USERINFO.replace_all(line, "$1[redacted]@");
    let line = CREDENTIAL.replace_all(&line, "$1$2[redacted]");
    let line = mask_json(&line)?;
    let line = IEEE.replace_all(&line, "[ieee]");
    let line = EUI64.replace_all(&line, "[ieee]");
    let line = MAC.replace_all(&line, "[mac]");
    let line = MATTER_INSTANCE.replace_all(&line, "[node-id]");
    let line = MATTER_PEER.replace_all(&line, "@[node-id]");
    let line = MATTER_NODE.replace_all(&line, "$1$2[node-id]");
    Ok(line.into_owned())
}

fn mask_json(line: &str) -> Redacted {
    let mut out = String::with_capacity(line.len());
    let mut depth = 0usize;
    let (mut in_string, mut escaped) = (false, false);
    for char in line.chars() {
        if depth == 0 {
            if char == '{' {
                depth = 1;
            } else {
                out.push(char);
            }
            continue;
        }
        match char {
            _ if escaped => escaped = false,
            '\\' if in_string => escaped = true,
            '"' => in_string = !in_string,
            '{' if !in_string => depth += 1,
            '}' if !in_string => {
                depth -= 1;
                if depth == 0 {
                    out.push_str("[payload]");
                }
            }
            _ => {}
        }
    }
    if depth == 0 {
        Ok(out)
    } else {
        Err(Unredactable)
    }
}
