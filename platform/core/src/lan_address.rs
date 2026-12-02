//! The Controller's address on the Home network, as Core guesses it.

use std::net::{IpAddr, Ipv4Addr, UdpSocket};

fn guess_outbound_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("1.1.1.1:80").ok()?;
    Some(socket.local_addr().ok()?.ip())
}

fn is_rfc1918_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 10 || (a == 192 && b == 168) || (a == 172 && (16..=31).contains(&b))
}

/// The private IPv4 address Core reaches the internet from. Core runs on the
/// host network, so it is the Controller's address on the Home network.
pub fn detect_lan_ipv4() -> Option<String> {
    match guess_outbound_ip()? {
        IpAddr::V4(ip) if is_rfc1918_ipv4(ip) => Some(ip.to_string()),
        _ => None,
    }
}
