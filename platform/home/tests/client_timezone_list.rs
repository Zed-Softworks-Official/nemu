//! The clients' Home timezone list (`@nemu/controller/timezones`, generated
//! into `timezone-data.ts`) is a fixed tzdata snapshot; this Controller
//! checks saved names against chrono-tz's own (NEM-439). Fails when either moves on and a name the clients offer
//! would be refused.

use nemu_home::home_timezone;

const CLIENT_LIST: &str = include_str!("../../../packages/controller/src/timezone-data.ts");

/// The quoted names in the `IANA_TIMEZONES` array.
fn listed_names() -> Vec<String> {
    let from = CLIENT_LIST
        .find("export const IANA_TIMEZONES")
        .expect("the client list declares it");
    let body = &CLIENT_LIST[from..];
    let body = &body[..body.find("\n]").expect("the array ends")];
    body.split('\'')
        .skip(1)
        .step_by(2)
        .map(str::to_owned)
        .collect()
}

#[test]
fn every_timezone_the_clients_offer_is_one_this_controller_accepts() {
    let listed = listed_names();
    assert!(listed.len() > 300, "read {} names", listed.len());
    let refused: Vec<_> = listed
        .iter()
        .filter(|timezone| !home_timezone::accepts(timezone))
        .collect();
    assert!(refused.is_empty(), "the Controller refuses {refused:?}");
}
