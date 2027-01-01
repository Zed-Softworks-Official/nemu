use std::sync::Arc;

use deadpool_diesel::postgres::{Manager, Pool, Runtime};
use dotenvy::dotenv;
use tokio::sync::broadcast;
use tracing::{info, level_filters::LevelFilter, warn};
use tracing_subscriber::EnvFilter;

mod archiver_control;
mod cli;
mod config;
#[cfg(test)]
mod lan_tests;
mod listen;
mod local_link;
mod log_reader;
mod network_manager;
mod restarter_control;
mod retention;
mod tls_provider;
mod updater_control;
mod valkey_cache;

use config::Config;
use nemu_api::ApiState;
use nemu_home::capabilities::{self, CapabilityService};
use nemu_home::devices::{DeviceRegistry, StateCache};
use nemu_home::identity::load_or_create_identity;
use nemu_home::{HealthFlags, Home, account_proof, pairing};
use nemu_mqtt::{create_client, spawn_mqtt_loop};
use nemu_relay::{CanaryRegistration, ConvexLink, RelayState, spawn_relay_loop};
use updater_control::SocketUpdater;

#[tokio::main]
async fn main() {
    tls_provider::install();
    dotenv().ok();

    let args: Vec<String> = std::env::args().skip(1).collect();
    if !args.is_empty() {
        let manager = Manager::new(Config::from_env().database_url, Runtime::Tokio1);
        let pool = Pool::builder(manager)
            .max_size(1)
            .build()
            .expect("failed to create database pool");
        std::process::exit(cli::run(&pool, &args).await);
    }

    init_tracing();

    let config = Config::from_env();
    let bridges = config
        .bridges
        .iter()
        .map(|bridge| format!("{}:{}", bridge.protocol, bridge.base_topic))
        .collect::<Vec<_>>()
        .join(", ");
    info!(listen = %config.listen_addr, mqtt = %format!("{}:{}", config.mqtt_host, config.mqtt_port), %bridges, "starting nemu-core");

    let manager = Manager::new(config.database_url.clone(), Runtime::Tokio1);
    let pool = Pool::builder(manager)
        .max_size(16)
        .build()
        .expect("failed to create database pool");

    {
        let conn = pool.get().await.expect("failed to get db connection");
        conn.interact(nemu_db::run_pending_migrations)
            .await
            .expect("db interact failed")
            .expect("db migrate/ping failed");
        info!("database migrations applied; pool ready");
    }

    let archiver: Arc<dyn nemu_home::archiver_control::ArchiverControl> = Arc::new(
        archiver_control::SocketArchiver::new(config.archiver_socket.clone()),
    );
    if let Err(error) = nemu_home::home_backups::keep_after_restore_on(&pool, &archiver).await {
        warn!(%error, "failed to apply what the replaced Home handed over");
    }

    let identity = load_or_create_identity(&pool, &config.controller_name)
        .await
        .expect("failed to load controller identity");
    info!(
        controller_id = %identity.controller_id,
        name = %identity.name,
        "controller identity ready"
    );

    let identity = Arc::new(identity);
    let reader = nemu_system::HostReader::rooted_at("/");
    let host: Arc<dyn nemu_system::Host> = Arc::new(match &config.host_firmware {
        Some(firmware) => reader.with_firmware_at(firmware),
        None => reader,
    });
    let system = Arc::new(nemu_home::system::SystemMonitor::new(
        Arc::clone(&host),
        config.health_trend_journal_path.clone(),
    ));
    let convex = match &config.convex_site_url {
        Some(site_url) => match ConvexLink::production(
            site_url,
            config.convex_url_override.as_deref(),
            identity.clone(),
            system.clone(),
        ) {
            Ok(link) => Some(link),
            Err(error) => {
                warn!(%error, "NEMU_CONVEX_SITE_URL is unusable; skipping Convex");
                None
            }
        },
        None => {
            warn!("NEMU_CONVEX_SITE_URL unset; skipping Convex registration");
            None
        }
    };

    let account_verifier = match &config.clerk_issuer {
        Some(issuer) => match account_proof::AccountProofConfig::clerk(issuer) {
            Ok(proof) => Some(Arc::new(account_proof::AccountVerifier::new(proof))),
            Err(error) => {
                warn!(%error, "NEMU_CLERK_ISSUER is unusable; pairing can't verify Accounts");
                None
            }
        },
        None => {
            warn!("NEMU_CLERK_ISSUER unset; pairing can't verify Accounts");
            None
        }
    };

    match pairing::claim::open_on_boot(
        &pool,
        &identity.controller_id,
        system.boot_id(),
        chrono::Utc::now(),
    )
    .await
    {
        Ok(Some(expires_at)) => info!(
            %expires_at,
            "Claim window open: the first Account to pair on the LAN becomes the Owner"
        ),
        Ok(None) => {}
        Err(error) => warn!(%error, "failed to open the Claim window"),
    }

    let registry = Arc::new(DeviceRegistry::new());
    if let Err(e) = registry.load_from_db(&pool).await {
        tracing::warn!(error = %e, "failed to preload device registry from db");
    }

    let (mqtt_handle, eventloop) = create_client(&config.mqtt());
    let (events, _) = broadcast::channel(512);

    let history_manager = Manager::new(config.database_url.clone(), Runtime::Tokio1);
    let history_pool = Pool::builder(history_manager)
        .max_size(2)
        .build()
        .expect("failed to create history database pool");
    let history_query_manager = Manager::new(config.database_url.clone(), Runtime::Tokio1);
    let history_query_pool = Pool::builder(history_query_manager)
        .max_size(capabilities::history_query::HISTORY_QUERY_POOL_SIZE)
        .build()
        .expect("failed to create history query pool");
    let capabilities = Arc::new(CapabilityService::new(
        pool.clone(),
        history_pool,
        config.home.clone(),
        Arc::clone(&host),
    ));
    let home = Home {
        db: pool,
        history_query_pool,
        history_query_slots: std::sync::Arc::new(tokio::sync::Semaphore::new(
            capabilities::history_query::HISTORY_QUERY_CONCURRENCY,
        )),
        history_cursors: std::sync::Arc::new(std::sync::Mutex::new(
            capabilities::history_query::HistoryCursorStore::default(),
        )),
        registry,
        state_cache: Arc::new(StateCache::new()),
        capabilities,
        commands: Arc::new(mqtt_handle.clone()),
        events,
        command_outcomes: broadcast::channel(256).0,
        command_dispatch_window: nemu_home::ledger::dispatch_ttl(),
        health: Arc::new(HealthFlags::default()),
        system,
        identity,
        pairing_runs: Arc::default(),
        revocations: Arc::default(),
        approvals: Arc::default(),
        backup_keys: Arc::default(),
        home_backups: Arc::default(),
        cloud_backups: Arc::default(),
        cache: Arc::new(nemu_home::cache::Cache::new(home_cache(
            config.valkey_url.as_deref(),
        ))),
        account_verifier,
        updater: Arc::new(SocketUpdater::new(config.updater_socket.clone())),
        archiver,
        restarter: Arc::new(restarter_control::SocketRestarter::new(
            config.restarter_socket.clone(),
        )),
        controller_network: match config.system_bus_socket.as_deref() {
            Some(socket) => Arc::new(network_manager::NetworkManager::new(socket)),
            None => Arc::new(nemu_home::controller_network::MissingControllerNetwork),
        },
        controller_wifi: Arc::default(),
        backup_activity: Arc::default(),
        canary_convex: Arc::default(),
        trustworthy_time: Arc::default(),
        automations: Arc::default(),
        service_log: Arc::new(log_reader::SocketLogReader::new(
            config.log_reader_socket.clone(),
        )),
        service_log_tail_slots: Arc::new(tokio::sync::Semaphore::new(
            nemu_home::service_log::MAX_TAILS,
        )),
    };
    if let Err(error) = capabilities::history_budget::resolve_data_directory(&home).await {
        warn!(%error, "postgres data directory was not resolved");
    }
    if let Err(error) = nemu_home::backup_key::ensure(&home).await {
        warn!(%error, "failed to make the Home's Backup key");
    }
    home.capabilities.spawn_freshness_loop();
    home.capabilities
        .spawn_history_loop(std::sync::Arc::clone(&home.cache));
    retention::spawn(home.clone());
    nemu_home::system::spawn_sampler(home.clone());
    nemu_home::trustworthy_time::spawn(home.clone());
    nemu_home::automations::spawn(home.clone());
    if let Some(link) = &convex {
        home.cloud_backups.keep(Arc::new(
            nemu_relay::cloud_backup_link::ConvexCloudBackups::new(
                &link.site_url,
                Arc::clone(&link.sessions),
            ),
        ));
    }
    nemu_home::cloud_backups::spawn(home.clone());
    let relay = RelayState::new(home.clone(), convex);

    spawn_mqtt_loop(home.clone(), mqtt_handle, eventloop);
    let local_links = Arc::new(local_link::LocalLinks::new(
        relay.clone(),
        local_link::endpoint_config(),
    ));
    spawn_relay_loop(relay.clone(), Some(local_links.clone()));
    let canary = CanaryRegistration::new(relay.clone(), Some(local_links), {
        let identity = Arc::clone(&home.identity);
        move |site_url| ConvexLink::canary(site_url, Arc::clone(&identity))
    });
    home.canary_convex.keep(canary.clone());
    {
        let home = home.clone();
        tokio::spawn(async move {
            nemu_home::home_backups::until_restore_commits(&home).await;
            home.canary_convex
                .spawn_startup_follow(Arc::clone(&home.updater));
        });
    }
    pairing::approvals::spawn_expiry_loop(home.clone());

    let link_routes = local_link::routes(relay);

    let app = nemu_api::router(ApiState {
        home,
        version: env!("CARGO_PKG_VERSION"),
    })
    .merge(link_routes);
    let listener = tokio::net::TcpListener::bind(&config.listen_addr)
        .await
        .unwrap_or_else(|e| panic!("failed to bind {}: {e}", config.listen_addr));

    listen::serve(listener, app).await.expect("server error");
}

fn home_cache(url: Option<&str>) -> Arc<dyn nemu_home::cache::HomeCache> {
    let Some(url) = url else {
        warn!("NEMU_VALKEY_URL unset; reading everything from PostgreSQL");
        return Arc::new(nemu_home::cache::NoCache);
    };
    match valkey_cache::ValkeyCache::new(url) {
        Ok(cache) => Arc::new(cache),
        Err(error) => {
            warn!(%error, "NEMU_VALKEY_URL is unusable; reading everything from PostgreSQL");
            Arc::new(nemu_home::cache::NoCache)
        }
    }
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info"))
        .add_directive(LevelFilter::INFO.into());

    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .compact()
        .init();
}
