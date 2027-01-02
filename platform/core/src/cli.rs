use chrono::Utc;

use nemu_home::DbPool;
use nemu_home::host_time::HostTime;
use nemu_home::identity;
use nemu_home::pairing::claim::{self, OpenOutcome};
use nemu_system::HostReader;

const USAGE: &str = "usage: nemu-core [claim status | claim open]";

pub async fn run(pool: &DbPool, args: &[String]) -> i32 {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        ["claim", "status"] => match claim::status(pool, host_time()).await {
            Ok(status) => {
                println!("{status}");
                0
            }
            Err(error) => {
                eprintln!("could not read the Claim window: {error}");
                1
            }
        },
        ["claim", "open"] => match open_claim_window(pool).await {
            Ok(outcome) => {
                let (line, code) = open_line(&outcome);
                if code == 0 {
                    println!("{line}");
                } else {
                    eprintln!("{line}");
                }
                code
            }
            Err(error) => {
                eprintln!("could not open the Claim window: {error}");
                1
            }
        },
        _ => {
            eprintln!("{USAGE}");
            2
        }
    }
}

fn host_time() -> HostTime {
    HostTime::read(&HostReader::rooted_at("/"), Utc::now())
}

async fn open_claim_window(pool: &DbPool) -> Result<OpenOutcome, String> {
    match identity::stored_controller_id(pool).await? {
        Some(controller_id) => claim::open_from_host(pool, &controller_id, host_time()).await,
        None => Ok(OpenOutcome::Unregistered),
    }
}

pub fn open_line(outcome: &OpenOutcome) -> (String, i32) {
    match outcome {
        OpenOutcome::Opened { expires_at } => (
            claim::ClaimStatus::Open {
                expires_at: *expires_at,
            }
            .to_string(),
            0,
        ),
        OpenOutcome::AlreadyClaimed(status) => (
            format!("{status}: this Home is already claimed. An OS-level reset undoes a claim."),
            1,
        ),
        OpenOutcome::Unregistered => (
            "this Controller hasn't registered with Nemu yet: finish install first, then open the Claim window."
                .to_string(),
            1,
        ),
    }
}
