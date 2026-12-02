use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use rtc::peer_connection::transport::{RTCIceCandidate, RTCIceCandidateType};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CandidateKind {
    Host,
    ServerReflexive,
    /// An address learned from the peer's own traffic, such as a browser
    /// that offered only an mDNS `.local` name.
    PeerReflexive,
    Relay,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RouteEnd {
    pub kind: CandidateKind,
    pub address: SocketAddr,
}

/// The candidate pair ICE selected for a link.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Route {
    pub local: RouteEnd,
    pub remote: RouteEnd,
}

impl Route {
    /// Whether the link runs directly between two addresses on the Home
    /// network, which is how a Local link proves Presence (ADR-0044).
    pub fn is_lan_host_route(&self) -> bool {
        self.local.kind == CandidateKind::Host
            && matches!(
                self.remote.kind,
                CandidateKind::Host | CandidateKind::PeerReflexive
            )
            && same_home_network(self.local.address.ip(), self.remote.address.ip())
    }

    pub(crate) fn from_pair(local: &RTCIceCandidate, remote: &RTCIceCandidate) -> Option<Self> {
        Some(Self {
            local: RouteEnd::from_candidate(local)?,
            remote: RouteEnd::from_candidate(remote)?,
        })
    }
}

impl RouteEnd {
    fn from_candidate(candidate: &RTCIceCandidate) -> Option<Self> {
        Some(Self {
            kind: candidate_kind(candidate.typ)?,
            address: SocketAddr::new(candidate.address.parse().ok()?, candidate.port),
        })
    }
}

fn candidate_kind(kind: RTCIceCandidateType) -> Option<CandidateKind> {
    match kind {
        RTCIceCandidateType::Host => Some(CandidateKind::Host),
        RTCIceCandidateType::Srflx => Some(CandidateKind::ServerReflexive),
        RTCIceCandidateType::Prflx => Some(CandidateKind::PeerReflexive),
        RTCIceCandidateType::Relay => Some(CandidateKind::Relay),
        _ => None,
    }
}

/// Whether a connection between `local` (Core's end) and `remote` (the
/// client's) runs inside the Home network: both private or link-local IPv4,
/// both IPv6 link-local or unique local, both loopback, or global IPv6 in the
/// same /64. Every Local link carrier asks this one rule (ADR-0044).
pub fn same_home_network(local: IpAddr, remote: IpAddr) -> bool {
    match (local.to_canonical(), remote.to_canonical()) {
        (IpAddr::V4(local), IpAddr::V4(remote)) => {
            (local.is_loopback() && remote.is_loopback()) || (lan_v4(local) && lan_v4(remote))
        }
        (IpAddr::V6(local), IpAddr::V6(remote)) => {
            (local.is_loopback() && remote.is_loopback())
                || (local.is_unicast_link_local() && remote.is_unicast_link_local())
                || (local.is_unique_local() && remote.is_unique_local())
                || (is_global_v6(local) && prefix_64(local) == prefix_64(remote))
        }
        _ => false,
    }
}

fn lan_v4(address: Ipv4Addr) -> bool {
    address.is_private() || address.is_link_local()
}

fn is_global_v6(address: Ipv6Addr) -> bool {
    !(address.is_loopback()
        || address.is_unspecified()
        || address.is_multicast()
        || address.is_unicast_link_local()
        || address.is_unique_local())
}

fn prefix_64(address: Ipv6Addr) -> [u16; 4] {
    let segments = address.segments();
    [segments[0], segments[1], segments[2], segments[3]]
}

#[cfg(test)]
mod tests {
    use super::same_home_network;

    fn same(local: &str, remote: &str) -> bool {
        same_home_network(local.parse().unwrap(), remote.parse().unwrap())
    }

    #[test]
    fn a_link_inside_the_home_network_counts() {
        for (local, remote) in [
            ("192.168.1.2", "192.168.1.20"),
            ("10.0.0.1", "172.16.4.1"),
            ("169.254.0.1", "169.254.10.1"),
            ("127.0.0.1", "127.0.0.1"),
            ("::1", "::1"),
            ("fe80::2", "fe80::1"),
            ("fd12::2", "fd12:3456::1"),
            ("::ffff:192.168.1.2", "::ffff:192.168.1.20"),
            ("192.168.1.2", "::ffff:192.168.1.20"),
            ("2001:db8:1:2::10", "2001:db8:1:2::20"),
        ] {
            assert!(same(local, remote), "{local} -> {remote}");
        }
    }

    #[test]
    fn a_link_from_outside_the_home_network_does_not() {
        for (local, remote) in [
            ("192.168.1.2", "8.8.8.8"),
            ("192.168.1.2", "100.64.0.1"),
            ("192.168.1.2", "::ffff:8.8.8.8"),
            ("2001:db8:1:2::10", "2001:db8:9:9::20"),
            ("192.168.1.2", "fd12::1"),
            ("127.0.0.1", "192.168.1.20"),
        ] {
            assert!(!same(local, remote), "{local} -> {remote}");
        }
    }
}
