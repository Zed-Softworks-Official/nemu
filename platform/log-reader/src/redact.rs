//! Redaction under the Support bundle rules (ADR-0026, ADR-0042).
//!
//! Every Service log line passes through [`redact`] before it leaves the Log
//! reader. A per-service rule handles each known log format first, then
//! generic patterns mask what any service might print. A line that a rule
//! recognises as carrying a payload but can't parse becomes
//! [`REDACTED_LINE`], so redaction fails closed.

use std::sync::LazyLock;

use regex::{Captures, Regex, RegexSet};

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

/// What the image's entrypoint and `initdb` print around a first start.
static POSTGRES_ENTRYPOINT: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r"^PostgreSQL Database directory appears to contain a database; Skipping initialization$",
        r"^PostgreSQL init process complete; ready for start up\.$",
        r#"^The files belonging to this database system will be owned by user "\w+"\.$"#,
        r"^This user must also own the server process\.$",
        r#"^The database cluster will be initialized with locale "[\w.@-]+"\.$"#,
        r#"^The default database encoding has accordingly been set to "[\w-]+"\.$"#,
        r#"^The default text search configuration will be set to "\w+"\.$"#,
        r"^Data page checksums are (?:enabled|disabled)\.$",
        r"^(?:fixing permissions on existing directory|creating directory) /[\w/.-]+ \.\.\. ok$",
        r"^(?:creating subdirectories|creating configuration files|running bootstrap script|performing post-bootstrap initialization|syncing data to disk) \.\.\. ok$",
        r"^selecting (?:dynamic shared memory implementation|default max_connections|default shared_buffers|default time zone) \.\.\. [\w/+-]+$",
        r"^sh: locale: not found$",
        r"^Success\. You can now start the database server using:$",
        r"^ {4}pg_ctl -D /[\w/.-]+ -l logfile start$",
        r#"^initdb: warning: enabling "trust" authentication for local connections$"#,
        r"^initdb: hint: You can change this by editing pg_hba\.conf or using the option -A, or --auth-local and --auth-host, the next time you run initdb\.$",
        r"^ done$",
        r"^server (?:started|stopped)$",
        r"^CREATE DATABASE$",
        r"^/usr/local/bin/docker-entrypoint\.sh: ignoring /docker-entrypoint-initdb\.d/\*$",
    ])
    .expect("redaction pattern")
});
static POSTGRES_WAITING: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^waiting for server to (?:start|shut down)\.+"));

/// Statements and row details carry Device state. Any other line without the
/// prefix may continue a multi-line statement.
fn postgresql(line: &str) -> Redacted {
    if POSTGRES_ENTRYPOINT.is_match(line) {
        return Ok(line.to_string());
    }
    if let Some(waiting) = POSTGRES_WAITING.find(line) {
        return Ok(format!(
            "{}{}",
            waiting.as_str(),
            postgresql_entry(&line[waiting.end()..])?
        ));
    }
    postgresql_entry(line)
}

fn postgresql_entry(line: &str) -> Redacted {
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

/// What the image's entrypoint prints around a start, and the `)` that ends
/// the version line's commit hash.
static Z2M_ENTRYPOINT: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r"^Using '/[\w/.-]+' as data directory$",
        r"^Starting Zigbee2MQTT without watchdog\.$",
        r"^Migration notes written in /[\w/.-]+\.log$",
        r"^Onboarding page is available at http://[\d.]+:\d+/$",
        r"^\)$",
    ])
    .expect("redaction pattern")
});

/// Zigbee2MQTT quotes friendly names, topics and payloads. Any other line
/// without the prefix may continue a multi-line message.
fn zigbee(line: &str) -> Redacted {
    if Z2M_ENTRYPOINT.is_match(line) {
        return Ok(line.to_string());
    }
    let parts = Z2M_PREFIX.captures(line).ok_or(Unredactable)?;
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
    } else if let Some(known) = z2m_known(message) {
        Some(known)
    } else {
        let message = Z2M_DEVICE_ROW.replace(message, "[device] ([ieee]): ");
        Some(QUOTED.replace_all(&message, "'[redacted]'").into_owned())
    };
    message
        .map(|message| format!("{prefix}{message}"))
        .ok_or(Unredactable)
}

static Z2M_FIRMWARE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^Coordinator firmware version: '(\{.*\})'$"));
static Z2M_FIRMWARE_TYPE: LazyLock<Regex> = LazyLock::new(|| regex(r"^[\w./-]{1,32}$"));
static Z2M_FIRMWARE_REVISION: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^[\w.]{1,24}(?: \[\w+\])?$"));
static Z2M_BACKUP: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^Wrote coordinator backup to '/[\w/.-]+'$"));

/// Quoted text that names no Device: the coordinator's firmware and backup.
fn z2m_known(message: &str) -> Option<String> {
    if Z2M_BACKUP.is_match(message) {
        return Some(message.to_string());
    }
    let firmware: serde_json::Value =
        serde_json::from_str(&Z2M_FIRMWARE.captures(message)?[1]).ok()?;
    let kind = firmware["type"]
        .as_str()
        .filter(|kind| Z2M_FIRMWARE_TYPE.is_match(kind))?;
    let revision = match &firmware["meta"]["revision"] {
        serde_json::Value::String(revision) if Z2M_FIRMWARE_REVISION.is_match(revision) => {
            revision.clone()
        }
        serde_json::Value::Number(revision) => revision.to_string(),
        _ => return None,
    };
    Some(format!(
        "Coordinator firmware version: {kind}, revision {revision}"
    ))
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
static MATTER_DISCRIMINATOR: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?i)\b(discriminator)(\s*[=:]\s*|\s+)(?:0x[0-9a-f]+|\d+)\b"));

/// Lines that continue a matter.js warning or a Node.js crash without naming
/// a Device: a missing cluster, a stack frame, the Node.js version.
static MATTER_SAFE_CONTINUATION: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r"^  missing \w+ \w+: Mandatory (?:server|client) cluster \w+ is missing$",
        r"^    at [\w$.<>\[\] ]+ \((?:file://|node:)[\w@+./:-]+:\d+:\d+\)$",
        r"^    at (?:file://|node:)[\w@+./:-]+:\d+:\d+$",
        r"^Node\.js v[\d.]+$",
    ])
    .expect("redaction pattern")
});

/// Any other line in neither format continues a multi-line structure, which
/// may hold Device state.
fn matter(line: &str) -> Redacted {
    let line = matter_line(line)?;
    Ok(MATTER_DISCRIMINATOR
        .replace_all(&line, "$1$2[redacted]")
        .into_owned())
}

fn matter_line(line: &str) -> Redacted {
    if MATTER_SAFE_CONTINUATION.is_match(line) {
        return Ok(line.to_string());
    }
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
/// A Matter setup passcode or manual pairing code, and an `MT:` QR payload.
static PAIRING_CODE: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?i)\b(passcode|pin[ _-]?code|(?:setup|pairing|manual)[ _-]?(?:pin[ _-]?)?code)(\s*[=:]\s*|\s+)[0-9][0-9-]*",
    )
});
static MATTER_QR: LazyLock<Regex> = LazyLock::new(|| regex(r"\bMT:[A-Z0-9.-]+"));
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
    let line = PAIRING_CODE.replace_all(&line, "$1$2[redacted]");
    let line = MATTER_QR.replace_all(&line, "[redacted]");
    let line = mask_json(&line)?;
    let line = IEEE.replace_all(&line, "[ieee]");
    let line = EUI64.replace_all(&line, "[ieee]");
    let line = MAC.replace_all(&line, "[mac]");
    let line = MATTER_INSTANCE.replace_all(&line, "[node-id]");
    let line = MATTER_PEER.replace_all(&line, "@[node-id]");
    let line = MATTER_NODE.replace_all(&line, "$1$2[node-id]");
    Ok(line.into_owned())
}

/// A socket address as matter.js prints a bind failure: `{::}:5540`.
static BRACED_BIND_ADDRESS: LazyLock<Regex> = LazyLock::new(|| regex(r"^\{([0-9A-Fa-f:.]+)\}:\d+"));

fn mask_json(line: &str) -> Redacted {
    let mut out = String::with_capacity(line.len());
    let mut depth = 0usize;
    let (mut in_string, mut escaped) = (false, false);
    let mut copy_until = 0;
    for (index, char) in line.char_indices() {
        if index < copy_until {
            out.push(char);
            continue;
        }
        if depth == 0 {
            if char == '{' {
                if let Some(bind) = braced_bind_address(&line[index..]) {
                    copy_until = index + bind;
                    out.push(char);
                } else {
                    depth = 1;
                }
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

/// The length of the bind address at the start of `text`, when its braces
/// hold an IP address rather than a payload.
fn braced_bind_address(text: &str) -> Option<usize> {
    let bind = BRACED_BIND_ADDRESS.captures(text)?;
    bind[1].parse::<std::net::IpAddr>().ok()?;
    Some(bind[0].len())
}
