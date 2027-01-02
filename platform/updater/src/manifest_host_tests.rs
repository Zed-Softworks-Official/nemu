use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::{DirectoryManifestHost, ManifestCaller, ManifestLimits, RemoteManifestHost};
use crate::build_identity::sha256;
use crate::manifest::{ManifestHost, ManifestHostError, ReleaseManifest};
use crate::test_support::{
    TempHome, next_signing_key, pinned_services, place_first_wrapper, release_manifest,
    release_signing_key, signed_with,
};
use crate::{ReleaseChannel, files};

const SLOW: Duration = Duration::from_secs(3);
const BOUNDED: Duration = Duration::from_secs(6);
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
        Self::reading(move |_, socket| answer(socket))
    }

    fn reading(
        answer: impl Fn(&str, &mut TcpStream) -> std::io::Result<()> + Send + Sync + 'static,
    ) -> Self {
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
                    let mut request = String::new();
                    let mut reader = BufReader::new(socket.try_clone().unwrap());
                    while reader.read_line(&mut request).unwrap_or(0) > 2 {}
                    let _ = answer(&request, &mut socket);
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

struct Site {
    server: Server,
    answer: Arc<Mutex<(&'static str, Vec<u8>)>>,
    bodies_sent: Arc<AtomicUsize>,
}

impl Site {
    fn publishing(manifest: Vec<u8>) -> Self {
        let answer = Arc::new(Mutex::new(("200 OK", manifest)));
        let bodies_sent = Arc::new(AtomicUsize::new(0));
        let (answers, counted) = (Arc::clone(&answer), Arc::clone(&bodies_sent));
        let server = Server::reading(move |request, socket| {
            let (status, body) = answers.lock().unwrap().clone();
            let etag = format!("\"{}\"", sha256(&body));
            if request.contains(&format!("If-None-Match: {etag}\r\n")) {
                return write!(
                    socket,
                    "HTTP/1.1 304 Not Modified\r\nETag: {etag}\r\nConnection: close\r\n\r\n"
                );
            }
            counted.fetch_add(1, Ordering::SeqCst);
            write!(
                socket,
                "HTTP/1.1 {status}\r\nETag: {etag}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )?;
            socket.write_all(&body)
        });
        Self {
            server,
            answer,
            bodies_sent,
        }
    }

    fn now_answers(&self, status: &'static str, body: &[u8]) {
        *self.answer.lock().unwrap() = (status, body.to_vec());
    }

    fn bodies_sent(&self) -> usize {
        self.bodies_sent.load(Ordering::SeqCst)
    }

    fn fetch(&self, home: &TempHome) -> Vec<u8> {
        asks_once(home, &self.server)
            .fetch(ReleaseChannel::Stable)
            .unwrap()
            .unwrap()
    }
}

fn release(version: &str) -> Vec<u8> {
    let manifest = ReleaseManifest {
        platform_version: version.to_string(),
        release_notes: Some("notes ".repeat(2_000)),
        ..release_manifest(pinned_services(2), false)
    };
    signed_with(&manifest, &release_signing_key())
}

fn kept() -> Vec<u8> {
    release("0.4.10")
}

fn served() -> Vec<u8> {
    release("0.4.11")
}

fn head(socket: &mut TcpStream, length: usize) -> std::io::Result<()> {
    write!(
        socket,
        "HTTP/1.1 200 OK\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n"
    )
}

fn pinned_home() -> TempHome {
    let home = TempHome::new();
    place_first_wrapper(home.path(), &release_signing_key());
    home
}

fn home_keeping_a_manifest() -> TempHome {
    let home = pinned_home();
    files::write(&kept_file(&home), kept()).unwrap();
    home
}

fn kept_file(home: &TempHome) -> PathBuf {
    home.path().join("updater/manifests/stable.json")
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
    let home = pinned_home();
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
    assert_eq!(fetched, Ok(Some(kept())));
    fetch_until_served(&manifests);
}

#[test]
fn a_channel_with_no_kept_manifest_can_be_used_once_its_slow_one_has_arrived() {
    let home = pinned_home();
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
                let empty = pinned_home();

                let fetched = host(&keeping, server).fetch(ReleaseChannel::Stable);
                let nothing_kept = host(&empty, server).fetch(ReleaseChannel::Stable);

                assert_eq!(fetched, Ok(Some(kept())));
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

    assert_eq!(fetched, Ok(Some(kept())));
    assert_eq!(
        sent.load(Ordering::SeqCst),
        sent_by_then,
        "it still downloads"
    );
}

#[test]
fn fetches_of_a_channel_at_the_same_time_share_one_download() {
    let home = pinned_home();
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

#[test]
fn an_unchanged_manifest_is_not_sent_again() {
    let home = pinned_home();
    let site = Site::publishing(served());

    let fetched = [(); 3].map(|()| site.fetch(&home));

    assert!(fetched == [served(), served(), served()]);
    assert_eq!(site.server.requests(), 3);
    assert_eq!(site.bodies_sent(), 1);
}

#[test]
fn a_changed_manifest_is_used_at_the_next_fetch_and_then_not_sent_again() {
    let home = pinned_home();
    let site = Site::publishing(kept());
    site.fetch(&home);

    site.now_answers("200 OK", &served());
    let fetched = [(); 2].map(|()| site.fetch(&home));

    assert!(fetched == [served(), served()]);
    assert_eq!(site.bodies_sent(), 2);
}

#[test]
fn an_answer_that_does_not_verify_is_returned_but_never_replaces_the_kept_manifest() {
    let home = pinned_home();
    let site = Site::publishing(served());
    site.fetch(&home);
    let login_page = b"<html>Sign in to this network</html>";

    site.now_answers("200 OK", login_page);
    let behind_the_login = site.fetch(&home);
    site.now_answers("503 Service Unavailable", b"down");
    let in_the_outage = site.fetch(&home);

    assert_eq!(behind_the_login, login_page);
    assert!(in_the_outage == served());
}

#[test]
fn a_home_without_a_pin_keeps_no_manifest() {
    let home = TempHome::new();
    let site = Site::publishing(served());

    let fetched = [(); 2].map(|()| site.fetch(&home));

    assert!(fetched == [served(), served()]);
    assert_eq!(site.bodies_sent(), 2);
    assert!(!kept_file(&home).exists());
}

#[test]
fn a_manifest_is_sent_again_when_the_kept_one_is_not_the_one_the_server_sent() {
    let changes: [fn(&TempHome); 3] = [
        |home| files::write(&kept_file(home), kept()).unwrap(),
        |home| files::remove(&kept_file(home)).unwrap(),
        |home| place_first_wrapper(home.path(), &next_signing_key()),
    ];
    for change in changes {
        let home = pinned_home();
        let site = Site::publishing(served());
        site.fetch(&home);

        change(&home);
        let fetched = site.fetch(&home);

        assert!(fetched == served());
        assert_eq!(site.bodies_sent(), 2);
    }
}

#[test]
fn an_unchanged_manifest_is_the_one_asked_about_even_if_the_kept_one_changes_meanwhile() {
    let home = pinned_home();
    let file = kept_file(&home);
    let server = Server::reading(move |request, socket| {
        if request.contains("If-None-Match: \"served\"\r\n") {
            files::write(&file, kept()).unwrap();
            return write!(
                socket,
                "HTTP/1.1 304 Not Modified\r\nConnection: close\r\n\r\n"
            );
        }
        let body = served();
        write!(
            socket,
            "HTTP/1.1 200 OK\r\nETag: \"served\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )?;
        socket.write_all(&body)
    });
    let manifests = asks_once(&home, &server);

    let fetched = [(); 2].map(|()| manifests.fetch(ReleaseChannel::Stable).unwrap().unwrap());

    assert!(fetched == [served(), served()]);
    assert!(std::fs::read(kept_file(&home)).unwrap() == kept());
}
