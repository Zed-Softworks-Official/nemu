use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use super::{DirectoryManifestHost, ManifestCaller, ManifestLimits, RemoteManifestHost};
use crate::manifest::{ManifestHost, ManifestHostError};
use crate::test_support::TempHome;
use crate::{ReleaseChannel, files};

const SLOW: Duration = Duration::from_secs(3);
const BOUNDED: Duration = Duration::from_secs(6);
const KEPT: &[u8] = b"kept";
const MAX_BYTES: u64 = 100_000;

fn asks_once(home: &TempHome, server: &Server) -> RemoteManifestHost {
    host(home, server, ManifestCaller::AsksOnce)
}

fn asks_again(home: &TempHome, server: &Server) -> RemoteManifestHost {
    host(home, server, ManifestCaller::AsksAgain)
}

fn host(home: &TempHome, server: &Server, caller: ManifestCaller) -> RemoteManifestHost {
    RemoteManifestHost {
        limits: ManifestLimits {
            answer_within: Duration::from_secs(1),
            connect_secs: 1,
            stalled_after_secs: 1,
            max_bytes: MAX_BYTES,
        },
        ..RemoteManifestHost::new(home.path(), &server.url, caller)
    }
}

type AHost = fn(&TempHome, &Server) -> RemoteManifestHost;

struct Server {
    url: String,
    requests: Arc<AtomicUsize>,
}

impl Server {
    fn new(answer: impl Fn(&mut TcpStream) -> std::io::Result<()> + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(AtomicUsize::new(0));
        let (counted, answer) = (Arc::clone(&requests), Arc::new(answer));
        std::thread::spawn(move || {
            for socket in listener.incoming() {
                let mut socket = socket.unwrap();
                counted.fetch_add(1, Ordering::SeqCst);
                let answer = Arc::clone(&answer);
                std::thread::spawn(move || {
                    let mut line = String::new();
                    let mut reader = BufReader::new(socket.try_clone().unwrap());
                    while reader.read_line(&mut line).unwrap_or(0) > 2 {}
                    let _ = answer(&mut socket);
                });
            }
        });
        Self { url, requests }
    }

    fn dripping() -> Self {
        Self::new(|socket| {
            let served = served();
            head(socket, served.len())?;
            let pieces = 15;
            for piece in served.chunks(served.len() / pieces) {
                socket.write_all(piece)?;
                std::thread::sleep(SLOW / pieces as u32);
            }
            Ok(())
        })
    }

    fn requests(&self) -> usize {
        self.requests.load(Ordering::SeqCst)
    }
}

fn served() -> Vec<u8> {
    b"served".repeat(2_000)
}

fn head(socket: &mut TcpStream, length: usize) -> std::io::Result<()> {
    write!(
        socket,
        "HTTP/1.1 200 OK\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n"
    )
}

fn home_keeping_a_manifest() -> TempHome {
    let home = TempHome::new();
    let kept = home.path().join("updater/manifests/stable.json");
    files::write(&kept, KEPT).unwrap();
    home
}

fn fetch_until_served(manifests: &RemoteManifestHost) {
    let started = Instant::now();
    while manifests.fetch(ReleaseChannel::Stable) != Ok(Some(served())) {
        assert!(started.elapsed() < SLOW * 4, "it was never used");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn a_manifest_that_arrives_slowly_but_steadily_is_used() {
    let home = TempHome::new();
    let server = Server::dripping();

    let fetched = asks_once(&home, &server).fetch(ReleaseChannel::Stable);

    assert_eq!(fetched, Ok(Some(served())));
    assert_eq!(
        DirectoryManifestHost::new(home.path()).fetch(ReleaseChannel::Stable),
        Ok(Some(served()))
    );
}

#[test]
fn a_request_gets_the_kept_manifest_while_a_slow_one_arrives_for_the_next_request() {
    let home = home_keeping_a_manifest();
    let server = Server::dripping();
    let manifests = asks_again(&home, &server);
    let started = Instant::now();

    let fetched = manifests.fetch(ReleaseChannel::Stable);

    assert!(started.elapsed() < SLOW, "it waited for the slow manifest");
    assert_eq!(fetched, Ok(Some(KEPT.to_vec())));
    fetch_until_served(&manifests);
}

#[test]
fn a_channel_with_no_kept_manifest_can_be_used_once_its_slow_one_has_arrived() {
    let home = TempHome::new();
    let server = Server::dripping();
    let manifests = asks_again(&home, &server);
    let started = Instant::now();

    let fetched = manifests.fetch(ReleaseChannel::Stable);

    assert!(started.elapsed() < SLOW, "it waited for the slow manifest");
    assert!(matches!(fetched, Err(ManifestHostError::Unavailable(_))));
    fetch_until_served(&manifests);
}

#[test]
fn a_download_that_stalls_or_never_answers_falls_back_to_the_kept_manifest_in_time() {
    let hold = || std::thread::sleep(BOUNDED * 10);
    let silent = [
        Server::new(move |socket| {
            head(socket, served().len())?;
            socket.write_all(b"only this")?;
            hold();
            Ok(())
        }),
        Server::new(move |_| {
            hold();
            Ok(())
        }),
    ];
    let started = Instant::now();

    std::thread::scope(|scope| {
        for (server, host) in silent
            .iter()
            .flat_map(|server| [(server, asks_once as AHost), (server, asks_again)])
        {
            scope.spawn(move || {
                let keeping = home_keeping_a_manifest();
                let empty = TempHome::new();

                let fetched = host(&keeping, server).fetch(ReleaseChannel::Stable);
                let nothing_kept = host(&empty, server).fetch(ReleaseChannel::Stable);

                assert_eq!(fetched, Ok(Some(KEPT.to_vec())));
                assert!(matches!(
                    nothing_kept,
                    Err(ManifestHostError::Unavailable(_))
                ));
            });
        }
    });

    assert!(started.elapsed() < BOUNDED, "{:?}", started.elapsed());
}

#[test]
fn a_download_that_never_ends_stops_at_the_size_limit() {
    let sent = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&sent);
    let server = Server::new(move |socket| {
        write!(socket, "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")?;
        loop {
            socket.write_all(&[b'x'; 10_000])?;
            counted.fetch_add(10_000, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(10));
        }
    });
    let home = home_keeping_a_manifest();

    let fetched = asks_once(&home, &server).fetch(ReleaseChannel::Stable);
    std::thread::sleep(SLOW);
    let sent_by_then = sent.load(Ordering::SeqCst);
    std::thread::sleep(Duration::from_secs(1));

    assert_eq!(fetched, Ok(Some(KEPT.to_vec())));
    assert_eq!(
        sent.load(Ordering::SeqCst),
        sent_by_then,
        "it still downloads"
    );
}

#[test]
fn fetches_of_a_channel_at_the_same_time_share_one_download() {
    let home = TempHome::new();
    let server = Server::dripping();

    std::thread::scope(|scope| {
        let fetches = [(); 4]
            .map(|()| scope.spawn(|| asks_once(&home, &server).fetch(ReleaseChannel::Stable)));
        for fetch in fetches {
            assert_eq!(fetch.join().unwrap(), Ok(Some(served())));
        }
    });

    assert_eq!(server.requests(), 1);
    asks_once(&home, &server)
        .fetch(ReleaseChannel::Stable)
        .unwrap();
    assert_eq!(server.requests(), 2);
}
