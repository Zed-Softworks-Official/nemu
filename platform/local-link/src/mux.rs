//! One UDP socket per local address, shared by every link of an endpoint.
//!
//! A packet from a remote address a link has already heard from goes to that
//! link. A packet from a new remote address must be an ICE check whose
//! USERNAME starts with a link's username fragment, and that address then
//! belongs to the link, up to a few addresses per link. Every other packet
//! is dropped.

use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};

use bytes::BytesMut;
use rtc::shared::ifaces::ifaces;
use rtc::stun::attributes::ATTR_USERNAME;
use rtc::stun::message::{Message, is_stun_message};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use tokio::task::AbortHandle;

const RECV_BUFFER: usize = 2048;
/// Remote addresses one link may learn. A browser has a handful of
/// candidates; past this, checks from new addresses are dropped.
const MAX_PEERS_PER_LINK: usize = 16;

pub(crate) struct Packet {
    pub local: SocketAddr,
    pub peer: SocketAddr,
    pub data: BytesMut,
}

#[derive(Default)]
pub(crate) struct Mux {
    sockets: Mutex<Vec<Bound>>,
    routes: Arc<Mutex<Routes>>,
}

struct Bound {
    requested: SocketAddr,
    local: SocketAddr,
    socket: Arc<UdpSocket>,
    reader: AbortHandle,
}

impl Drop for Mux {
    fn drop(&mut self) {
        for bound in self.sockets.get_mut().unwrap().iter() {
            bound.reader.abort();
        }
    }
}

impl Mux {
    /// Binds each configured address not bound yet, and returns the local
    /// addresses links offer as host candidates. A wildcard address stands
    /// for every current non-loopback interface address of its family.
    /// A socket for an address no longer configured, such as one of an
    /// interface that went away, is closed once no link offers it.
    pub(crate) fn listen(&self, bind: &[SocketAddr]) -> io::Result<Vec<SocketAddr>> {
        self.listen_on(&resolve(bind)?)
    }

    fn listen_on(&self, addresses: &[SocketAddr]) -> io::Result<Vec<SocketAddr>> {
        let mut sockets = self.sockets.lock().unwrap();
        let routes = self.routes.lock().unwrap();
        sockets.retain(|bound| {
            let keep = addresses.contains(&bound.requested) || routes.offered(bound.local);
            if !keep {
                bound.reader.abort();
            }
            keep
        });
        drop(routes);
        let mut locals = Vec::new();
        let mut failure = None;
        for &requested in addresses {
            if let Some(bound) = sockets.iter().find(|bound| bound.requested == requested) {
                locals.push(bound.local);
                continue;
            }
            match self.bind(requested) {
                Ok(bound) => {
                    locals.push(bound.local);
                    sockets.push(bound);
                }
                Err(error) => failure = Some(error),
            }
        }
        if locals.is_empty() {
            return Err(failure.unwrap_or_else(|| {
                io::Error::new(io::ErrorKind::AddrNotAvailable, "no address to listen on")
            }));
        }
        Ok(locals)
    }

    fn bind(&self, requested: SocketAddr) -> io::Result<Bound> {
        let socket = std::net::UdpSocket::bind(requested)?;
        socket.set_nonblocking(true)?;
        let socket = Arc::new(UdpSocket::from_std(socket)?);
        let local = socket.local_addr()?;
        let reader = tokio::spawn(read(socket.clone(), local, self.routes.clone()));
        Ok(Bound {
            requested,
            local,
            socket,
            reader: reader.abort_handle(),
        })
    }

    /// Claims `ufrag` for a link that offered `locals` as its candidates.
    pub(crate) fn register(
        &self,
        ufrag: String,
        locals: &[SocketAddr],
        packets: mpsc::Sender<Packet>,
    ) -> Registration {
        let mut routes = self.routes.lock().unwrap();
        routes.next_link += 1;
        let link = routes.next_link;
        routes.ufrags.insert(ufrag, Inbox { link, packets });
        routes.locals.insert(link, locals.to_vec());
        Registration {
            routes: self.routes.clone(),
            link,
        }
    }

    pub(crate) async fn send(&self, local: SocketAddr, peer: SocketAddr, data: &[u8]) {
        let socket = self
            .sockets
            .lock()
            .unwrap()
            .iter()
            .find(|bound| bound.local == local)
            .map(|bound| bound.socket.clone());
        if let Some(socket) = socket {
            let _ = socket.send_to(data, peer).await;
        }
    }
}

/// A link's claim on its username fragment and the remote addresses it has
/// heard from, given up when the link ends.
pub(crate) struct Registration {
    routes: Arc<Mutex<Routes>>,
    link: u64,
}

impl Drop for Registration {
    fn drop(&mut self) {
        let mut routes = self.routes.lock().unwrap();
        routes.ufrags.retain(|_, inbox| inbox.link != self.link);
        routes.peers.retain(|_, inbox| inbox.link != self.link);
        routes.locals.remove(&self.link);
    }
}

#[derive(Default)]
struct Routes {
    next_link: u64,
    ufrags: HashMap<String, Inbox>,
    peers: HashMap<(SocketAddr, SocketAddr), Inbox>,
    /// The local addresses each link offered as candidates.
    locals: HashMap<u64, Vec<SocketAddr>>,
}

#[derive(Clone)]
struct Inbox {
    link: u64,
    packets: mpsc::Sender<Packet>,
}

impl Routes {
    fn offered(&self, local: SocketAddr) -> bool {
        self.locals.values().any(|locals| locals.contains(&local))
    }

    fn deliver(&mut self, packet: Packet) {
        let key = (packet.local, packet.peer);
        let inbox = match self.peers.get(&key) {
            Some(inbox) => inbox.clone(),
            None => {
                let Some(inbox) = checked_ufrag(&packet.data)
                    .and_then(|ufrag| self.ufrags.get(&ufrag))
                    .cloned()
                else {
                    return;
                };
                let learned = self.peers.values().filter(|known| known.link == inbox.link);
                if learned.count() >= MAX_PEERS_PER_LINK {
                    return;
                }
                self.peers.insert(key, inbox.clone());
                inbox
            }
        };
        let _ = inbox.packets.try_send(packet);
    }
}

/// The local username fragment an ICE check names: the part of its
/// USERNAME before the colon.
fn checked_ufrag(data: &[u8]) -> Option<String> {
    if !is_stun_message(data) {
        return None;
    }
    let mut message = Message::new();
    message.unmarshal_binary(data).ok()?;
    let username = message.get(ATTR_USERNAME).ok()?;
    let username = String::from_utf8(username).ok()?;
    Some(username.split_once(':')?.0.to_owned())
}

async fn read(socket: Arc<UdpSocket>, local: SocketAddr, routes: Arc<Mutex<Routes>>) {
    let mut buffer = vec![0; RECV_BUFFER];
    loop {
        let (len, peer) = match socket.recv_from(&mut buffer).await {
            Ok(received) => received,
            Err(error) if is_transient(&error) => continue,
            Err(_) => return,
        };
        routes.lock().unwrap().deliver(Packet {
            local,
            peer,
            data: BytesMut::from(&buffer[..len]),
        });
    }
}

fn is_transient(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::ConnectionRefused
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::Interrupted
            | io::ErrorKind::WouldBlock
            | io::ErrorKind::TimedOut
    )
}

fn resolve(bind: &[SocketAddr]) -> io::Result<Vec<SocketAddr>> {
    let mut resolved = Vec::new();
    for &address in bind {
        if address.ip().is_unspecified() {
            for interface in ifaces()? {
                let Some(ip) = interface.addr.map(|addr| addr.ip()) else {
                    continue;
                };
                if ip.is_ipv4() == address.is_ipv4() && is_lan_interface(ip) {
                    push_unique(&mut resolved, SocketAddr::new(ip, address.port()));
                }
            }
        } else {
            push_unique(&mut resolved, address);
        }
    }
    Ok(resolved)
}

fn is_lan_interface(ip: IpAddr) -> bool {
    let link_local = match ip {
        IpAddr::V4(ip) => ip.is_link_local(),
        IpAddr::V6(ip) => ip.is_unicast_link_local(),
    };
    !(ip.is_loopback() || ip.is_unspecified() || link_local)
}

fn push_unique(addresses: &mut Vec<SocketAddr>, address: SocketAddr) {
    if !addresses.contains(&address) {
        addresses.push(address);
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn free_address() -> SocketAddr {
        std::net::UdpSocket::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
    }

    async fn bindable(address: SocketAddr) -> bool {
        for _ in 0..50 {
            if std::net::UdpSocket::bind(address).is_ok() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }

    #[tokio::test]
    async fn a_socket_for_an_address_that_is_gone_is_released_once_no_link_uses_it() {
        let mux = Mux::default();
        let kept = free_address();
        let gone = free_address();
        mux.listen_on(&[kept, gone]).unwrap();
        let (packets, _inbox) = mpsc::channel(1);
        let registration = mux.register("ufrag".to_owned(), &[gone], packets);

        assert_eq!(mux.listen_on(&[kept]).unwrap(), [kept]);
        assert!(
            std::net::UdpSocket::bind(gone).is_err(),
            "a link still uses the socket"
        );

        drop(registration);
        mux.listen_on(&[kept]).unwrap();
        assert!(bindable(gone).await, "the socket stayed bound");
        assert!(std::net::UdpSocket::bind(kept).is_err());
    }

    fn check(ufrag: &str) -> BytesMut {
        use rtc::stun::message::{BINDING_REQUEST, Setter, TransactionId};
        use rtc::stun::textattrs::Username;
        let mut message = Message::new();
        let setters: Vec<Box<dyn Setter>> = vec![
            Box::new(BINDING_REQUEST),
            Box::new(TransactionId::new()),
            Box::new(Username::new(ATTR_USERNAME, format!("{ufrag}:browser"))),
        ];
        message.build(&setters).unwrap();
        BytesMut::from(&message.raw[..])
    }

    #[test]
    fn a_link_learns_only_so_many_remote_addresses() {
        let mux = Mux::default();
        let local = free_address();
        let (packets, mut inbox) = mpsc::channel(4 * MAX_PEERS_PER_LINK);
        let _registration = mux.register("ufrag".to_owned(), &[local], packets);
        let mut routes = mux.routes.lock().unwrap();
        for port in 0..2 * MAX_PEERS_PER_LINK {
            let peer = SocketAddr::from(([192, 168, 1, 9], 40_000 + port as u16));
            routes.deliver(Packet {
                local,
                peer,
                data: check("ufrag"),
            });
        }
        let learned = routes.peers.len();
        drop(routes);
        assert_eq!(learned, MAX_PEERS_PER_LINK);
        let mut delivered = 0;
        while inbox.try_recv().is_ok() {
            delivered += 1;
        }
        assert_eq!(
            delivered, MAX_PEERS_PER_LINK,
            "checks past the limit are dropped"
        );
    }
}
