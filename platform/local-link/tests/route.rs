use nemu_local_link::{CandidateKind, Route, RouteEnd};

fn route(local: (CandidateKind, &str), remote: (CandidateKind, &str)) -> Route {
    Route {
        local: RouteEnd {
            kind: local.0,
            address: local.1.parse().unwrap(),
        },
        remote: RouteEnd {
            kind: remote.0,
            address: remote.1.parse().unwrap(),
        },
    }
}

use CandidateKind::{Host, PeerReflexive, Relay, ServerReflexive};

#[test]
fn host_to_host_between_private_addresses_is_a_lan_host_route() {
    assert!(route((Host, "192.168.1.10:6368"), (Host, "192.168.1.20:50000")).is_lan_host_route());
    assert!(route((Host, "10.0.0.2:6368"), (Host, "10.1.2.3:50000")).is_lan_host_route());
    assert!(route((Host, "172.16.0.2:6368"), (Host, "172.31.9.9:50000")).is_lan_host_route());
    assert!(route((Host, "[fd00::2]:6368"), (Host, "[fd00::3]:50000")).is_lan_host_route());
    assert!(route((Host, "[fe80::2]:6368"), (Host, "[fe80::3]:50000")).is_lan_host_route());
}

#[test]
fn a_browser_address_learned_from_its_traffic_counts_as_host() {
    assert!(
        route(
            (Host, "192.168.1.10:6368"),
            (PeerReflexive, "192.168.1.20:50000")
        )
        .is_lan_host_route()
    );
}

#[test]
fn global_ipv6_addresses_count_only_within_one_64_prefix() {
    assert!(
        route(
            (Host, "[2001:db8:1:2::10]:6368"),
            (Host, "[2001:db8:1:2::20]:50000")
        )
        .is_lan_host_route()
    );
    assert!(
        !route(
            (Host, "[2001:db8:1:2::10]:6368"),
            (Host, "[2001:db8:9:9::20]:50000")
        )
        .is_lan_host_route()
    );
}

#[test]
fn public_or_relayed_routes_are_not_lan_host_routes() {
    assert!(!route((Host, "192.168.1.10:6368"), (Host, "203.0.113.7:50000")).is_lan_host_route());
    assert!(!route((Host, "203.0.113.1:6368"), (Host, "203.0.113.7:50000")).is_lan_host_route());
    assert!(
        !route(
            (Host, "192.168.1.10:6368"),
            (ServerReflexive, "192.168.1.20:50000")
        )
        .is_lan_host_route()
    );
    assert!(!route((Host, "192.168.1.10:6368"), (Relay, "192.168.1.20:50000")).is_lan_host_route());
    assert!(
        !route(
            (ServerReflexive, "192.168.1.10:6368"),
            (Host, "192.168.1.20:50000")
        )
        .is_lan_host_route()
    );
    assert!(!route((Host, "100.64.0.1:6368"), (Host, "100.64.0.2:50000")).is_lan_host_route());
    assert!(!route((Host, "192.168.1.10:6368"), (Host, "[fd00::3]:50000")).is_lan_host_route());
}
