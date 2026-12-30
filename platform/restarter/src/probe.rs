use std::io::{Read, Write};
use std::time::{Duration, Instant};

use serde_json::Value;
use socket2::{Domain, SockAddr, Socket, Type};

use crate::host::Answer;

const MAX_REPLY_BYTES: usize = 64 * 1024;

const HEALTH_REQUEST: &[u8] =
    b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
const MQTT_CONNECT: &[u8] = b"\x10\x1a\x00\x04MQTT\x04\x02\x00\x0a\x00\x0enemu-restarter";
const MQTT_CONNACK: u8 = 0x20;

fn ask(
    address: &SockAddr,
    request: &[u8],
    within: Duration,
    enough: impl Fn(&[u8]) -> bool,
) -> Vec<u8> {
    let deadline = Instant::now() + within;
    let mut reply = Vec::new();
    let mut converse = || -> std::io::Result<()> {
        let left = || {
            deadline
                .checked_duration_since(Instant::now())
                .filter(|left| !left.is_zero())
                .ok_or(std::io::ErrorKind::TimedOut)
        };
        let mut socket = Socket::new(address.domain(), Type::STREAM, None)?;
        socket.connect_timeout(address, left()?)?;
        socket.set_write_timeout(Some(left()?))?;
        socket.set_read_timeout(Some(left()?))?;
        socket.write_all(request)?;
        let mut piece = [0u8; 4096];
        while !enough(&reply) && reply.len() < MAX_REPLY_BYTES {
            let _ = socket.set_read_timeout(Some(left()?));
            match socket.read(&mut piece)? {
                0 => break,
                read => reply.extend_from_slice(&piece[..read]),
            }
        }
        Ok(())
    };
    let _ = converse();
    reply
}

fn answered(yes: bool) -> Answer {
    if yes { Answer::Yes } else { Answer::No }
}

pub(crate) struct CoreHealth {
    pub(crate) answers: Answer,
    body: Value,
}

impl CoreHealth {
    pub(crate) fn ask(address: &SockAddr, within: Duration) -> Self {
        let reply = ask(address, HEALTH_REQUEST, within, |_| false);
        let text = String::from_utf8_lossy(&reply);
        Self {
            answers: answered(text.starts_with("HTTP/1.")),
            body: text
                .split_once("\r\n\r\n")
                .and_then(|(_, body)| serde_json::from_str(body).ok())
                .unwrap_or_default(),
        }
    }

    pub(crate) fn reaches_the_broker(&self) -> bool {
        self.body.get("mqtt").and_then(Value::as_bool) == Some(true)
    }

    pub(crate) fn adapter(&self, name: &str) -> Answer {
        self.body
            .get(name)
            .and_then(Value::as_bool)
            .filter(|_| self.reaches_the_broker())
            .map_or(Answer::Unknown, answered)
    }
}

pub(crate) fn mqtt(address: &SockAddr, within: Duration) -> Answer {
    let reply = ask(address, MQTT_CONNECT, within, |reply| !reply.is_empty());
    answered(reply.first() == Some(&MQTT_CONNACK))
}

pub(crate) fn valkey(address: &SockAddr, within: Duration) -> Answer {
    let reply = ask(address, b"PING\r\n", within, |reply| !reply.is_empty());
    answered(matches!(reply.first(), Some(b'+' | b'-')))
}

pub(crate) fn socket(address: &SockAddr, request: &str, within: Duration) -> Answer {
    debug_assert_eq!(address.domain(), Domain::UNIX);
    let reply = ask(address, request.as_bytes(), within, |reply| {
        !reply.is_empty()
    });
    answered(!reply.is_empty())
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc::{Receiver, channel};
    use std::time::{Duration, Instant};

    use socket2::SockAddr;

    use super::{CoreHealth, mqtt, valkey};
    use crate::host::Answer;

    const WITHIN: Duration = Duration::from_millis(300);

    fn server(reply: &'static [u8]) -> (SockAddr, Receiver<Vec<u8>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().into();
        let (send, asked) = channel();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = vec![0u8; 512];
            let read = stream.read(&mut request).unwrap();
            request.truncate(read);
            stream.write_all(reply).unwrap();
            send.send(request).unwrap();
        });
        (address, asked)
    }

    fn silent() -> (TcpListener, SockAddr) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().into();
        (listener, address)
    }

    fn closed() -> SockAddr {
        silent().1
    }

    #[test]
    fn a_broker_that_refuses_the_login_still_answers() {
        for connack in [b"\x20\x02\x00\x00", b"\x20\x02\x00\x05"] {
            let (address, asked) = server(connack);

            assert_eq!(mqtt(&address, WITHIN), Answer::Yes);
            let connect = asked.recv().unwrap();
            assert_eq!(connect[0], 0x10);
            assert_eq!(usize::from(connect[1]), connect.len() - 2);
        }
    }

    #[test]
    fn valkey_that_wants_a_password_still_answers() {
        for reply in [&b"+PONG\r\n"[..], b"-NOAUTH Authentication required.\r\n"] {
            assert_eq!(valkey(&server(reply).0, WITHIN), Answer::Yes);
        }
    }

    #[test]
    fn a_connection_that_is_accepted_and_dropped_is_no_answer() {
        assert_eq!(mqtt(&server(b"").0, WITHIN), Answer::No);
        assert_eq!(valkey(&server(b"").0, WITHIN), Answer::No);
        assert_eq!(CoreHealth::ask(&server(b"").0, WITHIN).answers, Answer::No);
    }

    #[test]
    fn a_service_that_accepts_and_says_nothing_does_not_answer_in_time() {
        let started = Instant::now();
        let (_hung, address) = silent();

        assert_eq!(mqtt(&address, WITHIN), Answer::No);
        assert_eq!(valkey(&address, WITHIN), Answer::No);
        assert_eq!(CoreHealth::ask(&address, WITHIN).answers, Answer::No);
        assert_eq!(mqtt(&closed(), WITHIN), Answer::No);
        assert!(started.elapsed() < WITHIN * 6);
    }

    #[test]
    fn a_reply_that_stalls_halfway_still_ends_in_time() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = SockAddr::from(listener.local_addr().unwrap());
        let (done, finished) = channel::<()>();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            std::thread::sleep(WITHIN * 2 / 3);
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\n");
            let _ = finished.recv();
        });
        let started = Instant::now();

        CoreHealth::ask(&address, WITHIN);

        assert!(started.elapsed() < WITHIN * 3 / 2);
        drop(done);
    }

    #[test]
    fn cores_health_says_which_adapters_answer() {
        let (address, _) = server(
            b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"status\":\"ok\",\"mqtt\":true,\"zigbee\":false,\"matter\":true,\"db\":true}",
        );

        let core = CoreHealth::ask(&address, WITHIN);

        assert_eq!(core.answers, Answer::Yes);
        assert_eq!(core.adapter("zigbee"), Answer::No);
        assert_eq!(core.adapter("matter"), Answer::Yes);
        assert_eq!(core.adapter("wifi"), Answer::Unknown);
    }

    #[test]
    fn a_core_that_fails_answers_but_says_nothing_about_the_adapters() {
        let (address, _) = server(b"HTTP/1.1 500 Internal Server Error\r\n\r\n");

        let core = CoreHealth::ask(&address, WITHIN);

        assert_eq!(core.answers, Answer::Yes);
        assert_eq!(core.adapter("zigbee"), Answer::Unknown);
    }

    #[test]
    fn adapters_are_unknown_while_core_is_down() {
        let core = CoreHealth::ask(&closed(), WITHIN);

        assert_eq!(core.answers, Answer::No);
        assert_eq!(core.adapter("zigbee"), Answer::Unknown);
    }

    #[test]
    fn adapters_are_unknown_while_core_cannot_reach_the_broker() {
        let (address, _) =
            server(b"HTTP/1.1 200 OK\r\n\r\n{\"mqtt\":false,\"zigbee\":false,\"matter\":false}");

        let core = CoreHealth::ask(&address, WITHIN);

        assert!(!core.reaches_the_broker());
        assert_eq!(core.adapter("zigbee"), Answer::Unknown);
        assert_eq!(core.adapter("matter"), Answer::Unknown);
    }
}
