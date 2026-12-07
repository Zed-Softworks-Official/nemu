
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub trait Database {
    fn dump(&self, out: &mut dyn Write) -> Result<(), String>;
    fn set_aside(&self) -> Result<(), String>;
    fn load(&self, input: &mut dyn Read) -> Result<(), String>;
    fn migrate(&self) -> Result<(), String>;
    fn bring_back(&self) -> Result<(), String>;
    fn discard_set_aside(&self) -> Result<(), String>;
}

#[derive(Debug, Clone)]
pub struct Postgres {
    prefix: Vec<String>,
    dump_prefix: Vec<String>,
    cwd: Option<PathBuf>,
    connect: Vec<String>,
    password: Option<String>,
    database: String,
    migrate_url: String,
}

impl Postgres {
    pub fn at_url(url: &str) -> Result<Self, String> {
        let parsed = ParsedUrl::parse(url)?;
        let mut connect = vec!["-h".to_string(), parsed.host.clone()];
        if let Some(port) = &parsed.port {
            connect.extend(["-p".to_string(), port.clone()]);
        }
        connect.extend(["-U".to_string(), parsed.user.clone()]);
        Ok(Self {
            prefix: Vec::new(),
            dump_prefix: Vec::new(),
            cwd: None,
            connect,
            password: parsed.password.clone(),
            database: parsed.database.clone(),
            migrate_url: url.to_string(),
        })
    }

    pub fn compose(controller_dir: &Path) -> Self {
        let env = std::fs::read_to_string(controller_dir.join(".env")).unwrap_or_default();
        let value = |key: &str| {
            env.lines()
                .filter_map(|line| line.trim().strip_prefix(key)?.strip_prefix('='))
                .map(|value| {
                    value
                        .trim()
                        .trim_matches('"')
                        .trim_matches('\'')
                        .to_string()
                })
                .next_back()
                .filter(|value| !value.is_empty())
        };
        let user = value("POSTGRES_USER").unwrap_or_else(|| "nemu".to_string());
        let password = value("POSTGRES_PASSWORD").unwrap_or_default();
        let database = value("POSTGRES_DB").unwrap_or_else(|| "nemu".to_string());
        let migrate_url = format!(
            "postgres://{}:{}@127.0.0.1:6370/{}",
            encode(&user),
            encode(&password),
            encode(&database)
        );
        let exec = ["docker", "compose", "exec", "-T", "postgres"].map(str::to_string);
        Self {
            prefix: exec.to_vec(),
            dump_prefix: ["nice", "-n", "19"].map(str::to_string).to_vec(),
            cwd: Some(controller_dir.to_path_buf()),
            connect: vec!["-U".to_string(), user],
            password: None,
            database,
            migrate_url,
        }
    }

    fn set_aside_name(&self) -> String {
        format!("{}_before_restore", self.database)
    }

    fn tool(&self, extra: &[String], tool: &str, database: &str) -> Command {
        let mut words: Vec<String> = self.prefix.clone();
        words.extend_from_slice(extra);
        words.push(tool.to_string());
        let mut command = Command::new(&words[0]);
        command.args(&words[1..]);
        command.args(&self.connect);
        command.arg("--no-password").arg("-d").arg(database);
        if let Some(cwd) = &self.cwd {
            command.current_dir(cwd);
        }
        if let Some(password) = &self.password {
            command.env("PGPASSWORD", password);
        }
        command
    }

    fn admin(&self, sql: &str) -> Result<String, String> {
        let output = self
            .tool(&[], "psql", "postgres")
            .args(["-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql])
            .stdin(Stdio::null())
            .output()
            .map_err(|error| format!("could not run psql: {error}"))?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
        } else {
            Err(format!(
                "psql failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ))
        }
    }

    fn exists(&self, name: &str) -> Result<bool, String> {
        Ok(self.admin(&format!(
            "SELECT 1 FROM pg_database WHERE datname = {}",
            literal(name)
        ))? == "1")
    }

    fn disconnect(&self, name: &str) -> Result<(), String> {
        self.admin(&format!(
            "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity \
             WHERE datname = {} AND pid <> pg_backend_pid()",
            literal(name)
        ))
        .map(|_| ())
    }
}

impl Database for Postgres {
    fn dump(&self, out: &mut dyn Write) -> Result<(), String> {
        let mut child = self
            .tool(&self.dump_prefix, "pg_dump", &self.database)
            .args(["--no-owner", "--no-privileges"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| format!("could not run pg_dump: {error}"))?;
        let mut stdout = child.stdout.take().expect("piped stdout");
        let copied = std::io::copy(&mut stdout, out);
        drop(stdout);
        let output = child
            .wait_with_output()
            .map_err(|error| format!("pg_dump failed: {error}"))?;
        copied.map_err(|error| format!("could not write the snapshot: {error}"))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!(
                "pg_dump failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ))
        }
    }

    fn set_aside(&self) -> Result<(), String> {
        let aside = self.set_aside_name();
        if self.exists(&aside)? {
            return Err(format!("{aside} is left from an earlier restore"));
        }
        self.disconnect(&self.database)?;
        self.admin(&format!(
            "ALTER DATABASE {} RENAME TO {}",
            identifier(&self.database),
            identifier(&aside)
        ))?;
        self.admin(&format!("CREATE DATABASE {}", identifier(&self.database)))
            .map(|_| ())
    }

    fn load(&self, input: &mut dyn Read) -> Result<(), String> {
        let mut child = self
            .tool(&[], "psql", &self.database)
            .args(["-X", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| format!("could not run psql: {error}"))?;
        let mut stdin = child.stdin.take().expect("piped stdin");
        if let Err(error) = restricted(input, &mut stdin) {
            drop(stdin);
            let _ = child.kill();
            let stderr = child
                .wait_with_output()
                .map(|output| String::from_utf8_lossy(&output.stderr).trim().to_string())
                .unwrap_or_default();
            return Err(format!("could not load the snapshot: {error} {stderr}"));
        }
        drop(stdin);
        let output = child
            .wait_with_output()
            .map_err(|error| format!("psql failed: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "loading the database failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(())
    }

    fn migrate(&self) -> Result<(), String> {
        use diesel::Connection;

        let mut conn = diesel::PgConnection::establish(&self.migrate_url)
            .map_err(|error| format!("could not connect to migrate: {error}"))?;
        nemu_db::run_pending_migrations(&mut conn)
    }

    fn bring_back(&self) -> Result<(), String> {
        let aside = self.set_aside_name();
        if !self.exists(&aside)? {
            return Ok(());
        }
        self.disconnect(&self.database)?;
        self.admin(&format!(
            "DROP DATABASE IF EXISTS {}",
            identifier(&self.database)
        ))?;
        self.admin(&format!(
            "ALTER DATABASE {} RENAME TO {}",
            identifier(&aside),
            identifier(&self.database)
        ))
        .map(|_| ())
    }

    fn discard_set_aside(&self) -> Result<(), String> {
        let aside = self.set_aside_name();
        self.disconnect(&aside)?;
        self.admin(&format!("DROP DATABASE IF EXISTS {}", identifier(&aside)))
            .map(|_| ())
    }
}

fn restricted(input: &mut dyn Read, out: &mut dyn Write) -> std::io::Result<()> {
    use std::io::BufRead;
    let mut key = [0u8; 16];
    rand::Rng::fill_bytes(&mut rand::rng(), &mut key);
    let key: String = key.iter().map(|byte| format!("{byte:02x}")).collect();
    writeln!(out, "\\restrict {key}")?;
    let mut lines = std::io::BufReader::new(input);
    let mut line = Vec::new();
    let mut copying = false;
    loop {
        line.clear();
        if lines.read_until(b'\n', &mut line)? == 0 {
            break;
        }
        let text = line.trim_ascii_end();
        if copying {
            copying = text != b"\\.";
        } else if text.starts_with(b"\\restrict ") || text.starts_with(b"\\unrestrict ") {
            continue;
        } else {
            copying = text.starts_with(b"COPY ") && text.ends_with(b"FROM stdin;");
        }
        out.write_all(&line)?;
    }
    Ok(())
}

struct ParsedUrl {
    user: String,
    password: Option<String>,
    host: String,
    port: Option<String>,
    database: String,
}

impl ParsedUrl {
    fn parse(url: &str) -> Result<Self, String> {
        let invalid = || format!("not a PostgreSQL URL: {url}");
        let rest = url
            .strip_prefix("postgres://")
            .or_else(|| url.strip_prefix("postgresql://"))
            .ok_or_else(invalid)?;
        let rest = rest.split('?').next().unwrap_or(rest);
        let (authority, database) = rest.split_once('/').ok_or_else(invalid)?;
        let (credentials, address) = authority.rsplit_once('@').ok_or_else(invalid)?;
        let (user, password) = match credentials.split_once(':') {
            Some((user, password)) => (user, Some(decode(password))),
            None => (credentials, None),
        };
        let (host, port) = match address.rsplit_once(':') {
            Some((host, port)) => (host, Some(port.to_string())),
            None => (address, None),
        };
        if user.is_empty() || host.is_empty() || database.is_empty() {
            return Err(invalid());
        }
        Ok(Self {
            user: decode(user),
            password,
            host: host.to_string(),
            port,
            database: decode(database),
        })
    }
}

fn identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

fn encode(text: &str) -> String {
    text.bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && let Some(hex) = text.get(index + 1..index + 3)
            && let Ok(byte) = u8::from_str_radix(hex, 16)
        {
            out.push(byte);
            index += 3;
            continue;
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::{Postgres, decode, encode, restricted};

    #[test]
    fn a_dump_reaches_psql_restricted_without_its_own_restrict_lines() {
        let dump = "\\restrict abc\nSET x = 1;\nCOPY public.t (a) FROM stdin;\n\\restrict data\n\\.\n\\unrestrict abc\n";
        let mut out = Vec::new();
        restricted(&mut dump.as_bytes(), &mut out).unwrap();
        let out = String::from_utf8(out).unwrap();
        let mut lines = out.lines();
        assert!(lines.next().unwrap().starts_with("\\restrict "));
        assert_eq!(
            lines.collect::<Vec<_>>(),
            [
                "SET x = 1;",
                "COPY public.t (a) FROM stdin;",
                "\\restrict data",
                "\\.",
            ]
        );
    }

    #[test]
    fn a_url_gives_the_tools_their_connection() {
        let postgres =
            Postgres::at_url("postgresql://nemu:p%40ss@127.0.0.1:55460/home?x=1").expect("url");
        assert_eq!(
            postgres.connect,
            ["-h", "127.0.0.1", "-p", "55460", "-U", "nemu"]
        );
        assert_eq!(postgres.password.as_deref(), Some("p@ss"));
        assert_eq!(postgres.database, "home");
        assert!(Postgres::at_url("mysql://x@y/z").is_err());
    }

    #[test]
    fn the_controller_database_comes_from_its_env_file() {
        let dir = std::env::temp_dir().join(format!("nemu-archiver-env-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".env"), "POSTGRES_PASSWORD=\"s3cr/t\"\nTZ=UTC\n").unwrap();
        let postgres = Postgres::compose(&dir);
        std::fs::remove_dir_all(&dir).unwrap();

        assert_eq!(postgres.connect, ["-U", "nemu"]);
        assert_eq!(postgres.database, "nemu");
        assert_eq!(
            postgres.migrate_url,
            "postgres://nemu:s3cr%2Ft@127.0.0.1:6370/nemu"
        );
        assert_eq!(decode(&encode("a b/c")), "a b/c");
    }
}
