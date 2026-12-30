use std::sync::LazyLock;

use regex::{Captures, Regex, RegexSet};

use crate::Service;

pub const REDACTED_LINE: &str = "[redacted line]";

pub struct Redactor {
    service: Service,
    in_private_key: bool,
    topic_list: Option<TopicList>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum KeyMarker {
    Begin,
    End,
}

static PRIVATE_KEY_MARKER: LazyLock<Regex> =
    LazyLock::new(|| regex(r"-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----"));

fn last_key_marker(line: &str) -> Option<KeyMarker> {
    PRIVATE_KEY_MARKER
        .captures_iter(line)
        .last()
        .map(|marker| match &marker[1] {
            "BEGIN" => KeyMarker::Begin,
            _ => KeyMarker::End,
        })
}

impl Redactor {
    pub fn new(service: Service) -> Self {
        Self {
            service,
            in_private_key: false,
            topic_list: None,
        }
    }

    pub fn snapshot(&mut self, lines: &[String]) -> Vec<String> {
        self.in_private_key = lines
            .iter()
            .find_map(|line| last_key_marker(line))
            .is_some_and(|marker| marker == KeyMarker::End);
        self.topic_list = None;
        lines.iter().map(|line| self.line(line)).collect()
    }

    pub fn line(&mut self, line: &str) -> String {
        match last_key_marker(line) {
            Some(marker) => {
                self.in_private_key = marker == KeyMarker::Begin;
                REDACTED_LINE.to_string()
            }
            None if self.in_private_key => REDACTED_LINE.to_string(),
            None => self.redact(line),
        }
    }

    fn redact(&mut self, line: &str) -> String {
        let line = ANSI.replace_all(line, "");
        if line.trim().is_empty() {
            return line.into_owned();
        }
        self.service_rule(&line)
            .and_then(|line| generic(&line))
            .unwrap_or_else(|Unredactable| REDACTED_LINE.to_string())
    }

    fn service_rule(&mut self, line: &str) -> Redacted {
        match self.service {
            Service::Core => core(line),
            Service::Postgresql => postgresql(line),
            Service::MqttBroker => mqtt_broker(&mut self.topic_list, line),
            Service::Valkey => valkey(line),
            Service::Zigbee => zigbee(line),
            Service::Matter => matter(line),
            Service::Updater | Service::LogReader | Service::Archiver | Service::Restarter => {
                journal(line)
            }
        }
    }
}

static PEM_BODY: LazyLock<Regex> = LazyLock::new(|| regex(r"[A-Za-z0-9+/=]{40,}"));

fn journal(line: &str) -> Redacted {
    let pem_body = PEM_BODY.find_iter(line).any(|run| {
        let hex = run.as_str().chars().all(|char| char.is_ascii_hexdigit());
        let digest = line[..run.start()].ends_with("sha256:") && run.len() == 64;
        let commit = run.len() == 40;
        !(hex && (digest || commit))
    });
    if pem_body {
        return Err(Unredactable);
    }
    Ok(line.to_string())
}

struct Unredactable;

type Redacted = Result<String, Unredactable>;

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("redaction pattern")
}

static ANSI: LazyLock<Regex> = LazyLock::new(|| regex(r"\x1b\[[0-9;]*[A-Za-z]"));

static CORE_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+(?:TRACE|DEBUG|INFO|WARN|ERROR) "));
static CORE_PANIC: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r"^thread '[\w-]*' panicked at [\w/.-]+:\d+:\d+:$",
        r"^note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace$",
    ])
    .expect("redaction pattern")
});
static FIELD: LazyLock<Regex> = LazyLock::new(|| regex(r"(?:^|\s)([A-Za-z_][\w.]*)="));
static NEXT_FIELD: LazyLock<Regex> = LazyLock::new(|| regex(r" [A-Za-z_][\w.]*="));
const SAFE_FIELDS: [&str; 14] = [
    "addr",
    "bridges",
    "cloud_url",
    "command_id",
    "controller_id",
    "devices",
    "endpoint",
    "failures",
    "listen",
    "mqtt",
    "peer",
    "protocol",
    "skipped",
    "store",
];

fn core(line: &str) -> Redacted {
    if CORE_PANIC.is_match(line) {
        return Ok(line.to_string());
    }
    if !CORE_PREFIX.is_match(line) {
        return Err(Unredactable);
    }
    fields(line)
}

fn fields(line: &str) -> Redacted {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(field) = FIELD.captures(rest) {
        let whole = field.get(0).expect("match");
        out.push_str(&rest[..whole.end()]);
        let value = &rest[whole.end()..];
        let unquoted_end = NEXT_FIELD
            .find(value)
            .map_or(value.len(), |next| next.start());
        if &field[1] == "error" {
            out.push_str(&mask_spans(&value[..unquoted_end], &['"', '`']).ok_or(Unredactable)?);
            rest = &value[unquoted_end..];
            continue;
        }
        if SAFE_FIELDS.contains(&&field[1]) {
            rest = value;
            continue;
        }
        out.push_str("[redacted]");
        let end = if let Some(quoted) = value.strip_prefix('"') {
            1 + closing_quote(quoted).ok_or(Unredactable)? + 1
        } else {
            unquoted_end
        };
        rest = &value[end..];
    }
    out.push_str(rest);
    Ok(out)
}

fn mask_spans(text: &str, quotes: &[char]) -> Option<String> {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find(quotes) {
        let quote = rest[open..].chars().next().expect("quote");
        let after = &rest[open + 1..];
        let close = closing(after, quote)?;
        out.push_str(&rest[..=open]);
        out.push_str("[redacted]");
        out.push(quote);
        rest = &after[close + 1..];
    }
    out.push_str(rest);
    Some(out)
}

fn closing_quote(text: &str) -> Option<usize> {
    closing(text, '"')
}

fn closing(text: &str, quote: char) -> Option<usize> {
    let mut escaped = false;
    for (index, char) in text.char_indices() {
        match char {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            _ if char == quote => return Some(index),
            _ => {}
        }
    }
    None
}

static POSTGRES_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(\d{4}-\d{2}-\d{2} [\d:.]+ \S+ \[\d+\] (\w+):\s+)"));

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

static POSTGRES_QUOTES_NO_VALUE: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r#"^listening on (?:Unix socket "/[\w/.-]+"|IPv[46] address "[0-9A-Fa-f:.]+", port \d+)$"#,
        r#"^background worker "[\w ]+" \(PID \d+\) exited with exit code \d+$"#,
    ])
    .expect("redaction pattern")
});

fn postgresql_entry(line: &str) -> Redacted {
    let prefix = POSTGRES_PREFIX.captures(line).ok_or(Unredactable)?;
    let message = &line[prefix[1].len()..];
    match &prefix[2] {
        "DETAIL" | "STATEMENT" | "CONTEXT" | "QUERY" => Ok(format!("{}[redacted]", &prefix[1])),
        "LOG" if POSTGRES_QUOTES_NO_VALUE.is_match(message) => Ok(line.to_string()),
        _ => mask_spans(message, &['"'])
            .map(|message| format!("{}{message}", &prefix[1]))
            .ok_or(Unredactable),
    }
}

static MOSQUITTO_PREFIX: LazyLock<Regex> = LazyLock::new(|| regex(r"^(\d+: )(.*)$"));

const CLIENT: &str = r"[\w.:@-]+";
const ADDRESS: &str = r"[0-9A-Fa-f:.]+:\d+";

static MOSQUITTO_ENTRYPOINT: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^chown: /mosquitto/[\w/.-]+: Read-only file system$"));

static MOSQUITTO_FIXED: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new(
        [
            r"^Info: running mosquitto as user: [\w-]+\.$",
            r"^mosquitto version [\d.]+ (?:starting|running|terminating)$",
            r"^Config loaded from /[\w/.-]+\.$",
            r"^(?:Bridge|Persistence|TLS|TLS-PSK|Websockets) support available\.$",
            r"^Opening ipv[46] listen socket on port \d+\.$",
            r"^Saving in-memory database to /[\w/.-]+\.$",
            r"^Reloading config\.$",
            r"^Restored \d+ (?:base messages|retained messages|clients|subscriptions|client messages)$",
            r"^No will message specified\.$",
            r"^Will message specified \(\d+ bytes\) \(r\d, q\d\)\.$",
            r"^New connection from ADDRESS on port \d+\.$",
            r"^Protocol error from ADDRESS: First packet not CONNECT \(\d+\)\.$",
            r"^Client (?:<unknown>|CLIENT) disconnected due to protocol error\.$",
            r"^Client CLIENT \[(?:ADDRESS|\(null\):0)\] disconnected(?:: [a-z ]+)?\.$",
            r"^Client CLIENT (?:disconnected|closed its connection|already connected, closing old connection|has exceeded timeout, disconnecting)\.$",
            r"^(?:Received (?:SUBSCRIBE|UNSUBSCRIBE|DISCONNECT|PINGREQ) from|Sending (?:SUBACK|UNSUBACK|PINGRESP) to) CLIENT$",
            r"^Sending CONNACK to CLIENT \(\d+, \d+\)$",
            r"^Sending (?:PUBACK|PUBREC|PUBREL|PUBCOMP) to CLIENT \(m\d+(?:, rc\d+)?\)$",
            r"^Received (?:PUBACK|PUBREC|PUBREL|PUBCOMP) from CLIENT \(Mid: \d+(?:, RC:\d+)?\)$",
        ]
        .map(mosquitto_pattern),
    )
    .expect("redaction pattern")
});
static MOSQUITTO_CONNECTED: LazyLock<Regex> = LazyLock::new(|| {
    regex(&mosquitto_pattern(
        r"^(New client connected from ADDRESS as CLIENT \(p\d, c\d, k\d+)(, u'.*')?(\)\.)$",
    ))
});
static MOSQUITTO_PUBLISH: LazyLock<Regex> = LazyLock::new(|| {
    regex(&mosquitto_pattern(
        r"^((?:Received PUBLISH from|Sending PUBLISH to) CLIENT \(d\d, q\d, r\d, m\d+, )'.*'(, \.\.\. \(\d+ bytes\)\))$",
    ))
});
static MOSQUITTO_LIST_START: LazyLock<Regex> = LazyLock::new(|| {
    regex(&mosquitto_pattern(
        r"^(?:Received (SUBSCRIBE|UNSUBSCRIBE) from (CLIENT)|Will message specified .*)$",
    ))
});
static MOSQUITTO_QOS: LazyLock<Regex> = LazyLock::new(|| regex(r" \(QoS [0-2]\)$"));

fn mosquitto_pattern(pattern: &str) -> String {
    pattern
        .replace("CLIENT", CLIENT)
        .replace("ADDRESS", ADDRESS)
}

enum TopicList {
    Subscribe(String),
    Unsubscribe(String),
    Will,
}

impl TopicList {
    fn starting(message: &str) -> Option<Self> {
        let start = MOSQUITTO_LIST_START.captures(message)?;
        Some(match start.get(1).map(|request| request.as_str()) {
            Some("SUBSCRIBE") => Self::Subscribe(start[2].to_string()),
            Some(_) => Self::Unsubscribe(start[2].to_string()),
            None => Self::Will,
        })
    }

    fn topic(&self, message: &str) -> Option<String> {
        let filter = message.starts_with('\t');
        match self {
            Self::Will | Self::Unsubscribe(_) if filter => Some("\t[topic]".to_string()),
            Self::Subscribe(_) if filter => MOSQUITTO_QOS
                .find(message)
                .map(|qos| format!("\t[topic]{}", qos.as_str())),
            Self::Will => None,
            Self::Unsubscribe(client) => {
                let topic = message.strip_prefix(client.as_str())?.strip_prefix(' ')?;
                (!topic.is_empty()).then(|| format!("{client} [topic]"))
            }
            Self::Subscribe(client) => {
                let rest = message.strip_prefix(client.as_str())?.strip_prefix(' ')?;
                let (qos, topic) = rest.split_once(' ')?;
                (matches!(qos, "0" | "1" | "2") && !topic.is_empty())
                    .then(|| format!("{client} {qos} [topic]"))
            }
        }
    }
}

fn mqtt_broker(topic_list: &mut Option<TopicList>, line: &str) -> Redacted {
    if MOSQUITTO_ENTRYPOINT.is_match(line) {
        return Ok(line.to_string());
    }
    let parts = MOSQUITTO_PREFIX.captures(line).ok_or(Unredactable)?;
    let (stamp, message) = (&parts[1], &parts[2]);
    if let Some(topic) = topic_list.as_ref().and_then(|list| list.topic(message)) {
        return Ok(format!("{stamp}{topic}"));
    }
    *topic_list = TopicList::starting(message);
    let message = if MOSQUITTO_FIXED.is_match(message) {
        message.to_string()
    } else if let Some(connected) = MOSQUITTO_CONNECTED.captures(message) {
        let username = connected.get(2).map_or("", |_| ", u'[redacted]'");
        format!("{}{username}{}", &connected[1], &connected[3])
    } else if MOSQUITTO_PUBLISH.is_match(message) {
        MOSQUITTO_PUBLISH
            .replace(message, "$1'[topic]'$2")
            .into_owned()
    } else {
        return Err(Unredactable);
    };
    Ok(format!("{stamp}{message}"))
}

static VALKEY_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(\d+:[XCSM] \d{2} [A-Z][a-z]{2} \d{4} [\d:.]+ [.*#-] )(.*)$"));
static VALKEY_SIGNAL: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"^\d+:signal-handler \(\d+\) Received SIG[A-Z]+ scheduling shutdown\.\.\.$")
});
static VALKEY_QUOTES_NO_VALUE: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r"^WARNING Memory overcommit must be enabled! .* To fix this issue add 'vm\.overcommit_memory = 1' to /etc/sysctl\.conf and then reboot or run the command 'sysctl vm\.overcommit_memory=1' for this to take effect\.$",
        r"^Static Module '\w+' successfully loaded \(version \d+\)$",
    ])
    .expect("redaction pattern")
});

static VALKEY_QUOTED: LazyLock<Regex> = LazyLock::new(|| regex(r#"(^|[^\w])'[^']*'|"[^"]*""#));
static VALKEY_LOOSE_QUOTE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?:^|[^\w])'|'(?:[^\w]|$)"));

fn valkey(line: &str) -> Redacted {
    if VALKEY_SIGNAL.is_match(line) {
        return Ok(line.to_string());
    }
    let parts = VALKEY_PREFIX.captures(line).ok_or(Unredactable)?;
    let message = &parts[2];
    if VALKEY_QUOTES_NO_VALUE.is_match(message) {
        return Ok(line.to_string());
    }
    let masked = VALKEY_QUOTED.replace_all(message, |quoted: &Captures| match quoted.get(1) {
        Some(before) => format!("{}'[redacted]'", before.as_str()),
        None => "\"[redacted]\"".to_string(),
    });
    let unmasked = masked
        .replace("'[redacted]'", "")
        .replace("\"[redacted]\"", "");
    if unmasked.contains('"') || VALKEY_LOOSE_QUOTE.is_match(&unmasked) {
        return Err(Unredactable);
    }
    Ok(format!("{}{masked}", &parts[1]))
}

static Z2M_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(\[[^\]]+\] \w+: \t?[\w:-]+: )(.*)$"));
static Z2M_PUBLISH: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^MQTT publish: topic '([^']*)', payload '.*'$"));
static Z2M_RECEIVED: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^Received MQTT message on '([^']*)' with data '.*'$"));
static Z2M_DEVICE_ROW: LazyLock<Regex> = LazyLock::new(|| regex(r"^.+ \(0x[0-9a-fA-F]{16}\): "));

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
        mask_quoted(&Z2M_DEVICE_ROW.replace(message, "[device] ([ieee]): "))
    };
    message
        .map(|message| format!("{prefix}{message}"))
        .ok_or(Unredactable)
}

fn mask_quoted(message: &str) -> Option<String> {
    let chars: Vec<char> = message.chars().collect();
    let word = |at: Option<&char>| at.is_some_and(|char| char.is_alphanumeric());
    let quotes: Vec<usize> = (0..chars.len())
        .filter(|&at| {
            chars[at] == '\'' && !(at > 0 && word(chars.get(at - 1)) && word(chars.get(at + 1)))
        })
        .collect();
    if quotes.len() % 2 == 1 {
        return None;
    }
    let mut out = String::with_capacity(message.len());
    let mut from = 0;
    for pair in quotes.chunks(2) {
        out.extend(&chars[from..=pair[0]]);
        out.push_str("[redacted]");
        from = pair[1];
    }
    out.extend(&chars[from..]);
    Some(out)
}

static Z2M_FIRMWARE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^Coordinator firmware version: '(\{.*\})'$"));
static Z2M_FIRMWARE_TYPE: LazyLock<Regex> = LazyLock::new(|| regex(r"^[\w./-]{1,32}$"));
static Z2M_FIRMWARE_REVISION: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^[\w.]{1,24}(?: \[\w+\])?$"));
static Z2M_BACKUP: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^Wrote coordinator backup to '/[\w/.-]+'$"));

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
static MATTER_BUS_TOPIC: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"\b(clear|publish|not publishing|meter observation for) ([^\s/]+?)(/|:? |:?$)")
});
static MATTER_JS: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^\d{4}-\d{2}-\d{2} [\d:.]+ \w+\s+\S+\s+"));
static MATTER_JS_VALUE: LazyLock<Regex> = LazyLock::new(|| regex(r" = .*$"));
static MATTER_DISCRIMINATOR: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?i)\b(discriminator)(\s*[=:]\s*|\s+)(?:0x[0-9a-f]+|\d+)\b"));

static MATTER_SAFE_CONTINUATION: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new([
        r"^  missing \w+ \w+: Mandatory (?:server|client) cluster \w+ is missing$",
        r"^    at [\w$.<>\[\] ]+ \((?:file://|node:)[\w@+./:-]+:\d+:\d+\)$",
        r"^    at (?:file://|node:)[\w@+./:-]+:\d+:\d+$",
        r"^Node\.js v[\d.]+$",
    ])
    .expect("redaction pattern")
});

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
        let line = fields(line)?;
        let line = MATTER_DEVICE.replace_all(&line, |found: &Captures| match found.get(2) {
            Some(base) => format!("{} {}/[device]", &found[1], base.as_str()),
            None => format!("{} [device]", &found[1]),
        });
        return Ok(MATTER_BUS_TOPIC
            .replace_all(&line, |found: &Captures| match &found[2] {
                "bridge" => found[0].to_string(),
                _ => format!("{} [device]{}", &found[1], &found[3]),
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
static PAIRING_CODE: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?i)\b(passcode|pin[ _-]?code|(?:setup|pairing|manual)[ _-]?(?:pin[ _-]?)?code)(\s*[=:]\s*|\s+)[0-9][0-9-]*",
    )
});
static MATTER_QR: LazyLock<Regex> = LazyLock::new(|| regex(r"\bMT:[A-Z0-9.-]+"));
static IEEE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)\b0x[0-9a-f]{16}\b"));
static EUI64: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)\b(?:[0-9a-f]{2}:){7}[0-9a-f]{2}\b"));
static MAC: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b"));
static MATTER_INSTANCE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?i)\b[0-9a-f]{16}-[0-9a-f]{16}\b"));
static UUID: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b")
});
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
    let line = UUID.replace_all(&line, "[uuid]");
    let line = MATTER_INSTANCE.replace_all(&line, "[node-id]");
    let line = MATTER_PEER.replace_all(&line, "@[node-id]");
    let line = MATTER_NODE.replace_all(&line, "$1$2[node-id]");
    Ok(line.into_owned())
}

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

fn braced_bind_address(text: &str) -> Option<usize> {
    let bind = BRACED_BIND_ADDRESS.captures(text)?;
    bind[1].parse::<std::net::IpAddr>().ok()?;
    Some(bind[0].len())
}
