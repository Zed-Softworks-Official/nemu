//! The Controller's address on the Home network, as Core guesses it.

use std::net::{IpAddr, Ipv4Addr, UdpSocket};

pub(crate) fn guess_outbound_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("1.1.1.1:80").ok()?;
    Some(socket.local_addr().ok()?.ip())
}

fn is_rfc1918_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 10 || (a == 192 && b == 168) || (a == 172 && (16..=31).contains(&b))
}

fn is_docker_bridge_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 172 && b == 17
}

fn lan_ip_preference(ip: Ipv4Addr) -> u8 {
    let [a, b, ..] = ip.octets();
    if a == 192 && b == 168 {
        0
    } else if a == 10 {
        1
    } else if is_docker_bridge_ipv4(ip) {
        3
    } else if a == 172 && (16..=31).contains(&b) {
        2
    } else {
        4
    }
}

/// Prefer a real home LAN address over Docker's 172.17 bridge.
pub fn detect_lan_ipv4(extra_sans: &[String]) -> Option<String> {
    let mut candidates: Vec<Ipv4Addr> = extra_sans
        .iter()
        .filter_map(|value| value.parse::<Ipv4Addr>().ok())
        .filter(|ip| is_rfc1918_ipv4(*ip))
        .collect();

    if let Some(IpAddr::V4(ip)) = guess_outbound_ip()
        && is_rfc1918_ipv4(ip)
    {
        candidates.push(ip);
    }

    candidates.sort_by_key(|ip| lan_ip_preference(*ip));
    candidates.first().map(ToString::to_string)
}
