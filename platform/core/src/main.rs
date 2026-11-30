use std::sync::Arc;

use deadpool_diesel::postgres::{Manager, Pool, Runtime};
use diesel_migrations::{EmbeddedMigrations, MigrationHarness, embed_migrations};
use dotenvy::dotenv;
use tokio::sync::broadcast;
use tracing::{info, level_filters::LevelFilter, warn};
use tracing_subscriber::EnvFilter;

const MIGRATIONS: EmbeddedMigrations = embed_migrations!("migrations");

mod account_proof;
mod api;
mod audit;
pub mod capabilities;
mod cli;
mod commands;
mod commissioning;
mod commissioning_progress;
mod config;
mod crypto;
mod db;
mod devices;
pub mod diagnostics;
mod events;
mod identity;
mod ledger;
mod listen;
mod mqtt;
mod pairing;
mod registration;
mod relay;
mod relay_crypto;
mod retention;
mod setup;
mod state;
mod tls;
mod tls_sync;
mod updater_control;

use capabilities::CapabilityService;
use config::Config;
use devices::{DeviceRegistry, StateCache};
use identity::load_or_create_identity;
use mqtt::{create_client, spawn_mqtt_loop};
use pairing::codes::mint_pairing_code;
use relay::client::spawn_relay_loop;
use state::{AppState, HealthFlags};
use updater_control::SocketUpdater;

#[tokio::main]
async fn main() {
    dotenv().ok();

    // Host subcommands (`claim status`, `claim open`) print only their result.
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

    // Run pending Diesel migrations, then verify connectivity.
    {
        let conn = pool.get().await.expect("failed to get db connection");
        conn.interact(|conn| {
            conn.run_pending_migrations(MIGRATIONS)
                .map_err(|e| e.to_string())?;
            use diesel::prelude::*;
            diesel::sql_query("SELECT 1")
                .execute(conn)
                .map_err(|e| e.to_string())?;
            Ok::<(), String>(())
        })
        .await
        .expect("db interact failed")
        .expect("db migrate/ping failed");
        info!("database migrations applied; pool ready");
    }

    if let Err(error) = capabilities::history_budget::resolve_data_directory(&pool).await {
        warn!(%error, "postgres data directory was not resolved");
    }

    let identity = load_or_create_identity(&pool, &config.controller_name)
        .await
        .expect("failed to load controller identity");
    info!(
        controller_id = %identity.controller_id,
        name = %identity.name,
        "controller identity ready"
    );

    let lan_ip = tls::detect_lan_ipv4(&config.tls_extra_sans);
    if let Some(ip) = &lan_ip {
        info!(lan_ip = %ip, "detected LAN IPv4 for trusted hostname");
    }

    let identity = Arc::new(identity);
    let convex = match &config.convex_site_url {
        Some(site_url) => {
            match registration::ControllerSessions::http(site_url, identity.clone(), lan_ip.clone())
            {
                Ok(sessions) => {
                    if let Err(error) = sessions.register().await {
                        warn!(%error, "initial Convex registration failed; will retry from relay loop");
                    }
                    Some(Arc::new(sessions))
                }
                Err(error) => {
                    warn!(%error, "NEMU_CONVEX_SITE_URL is unusable; skipping Convex");
                    None
                }
            }
        }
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

    // The Claim window opens on first boot with no Members, and after an
    // OS-level reset (ADR-0039).
    match pairing::claim::open_on_boot(&pool, chrono::Utc::now()).await {
        Ok(Some(expires_at)) => info!(
            %expires_at,
            "Claim window open: the first Account to pair on the LAN becomes the Owner"
        ),
        Ok(None) => {}
        Err(error) => warn!(%error, "failed to open the Claim window"),
    }

    // First-run bootstrap: mint a pairing code and print it when nobody is paired yet.
    match pairing::access_clients::count_access_clients(&pool).await {
        Ok(0) => match mint_pairing_code(&pool).await {
            Ok(code) => {
                info!("================================================");
                info!("No paired clients yet. Pairing code: {}", code.code);
                info!("Expires at: {}", code.expires_at);
                info!("================================================");
            }
            Err(e) => warn!(error = %e, "failed to mint bootstrap pairing code"),
        },
        Ok(_) => {}
        Err(e) => warn!(error = %e, "failed to count access clients"),
    }

    let registry = Arc::new(DeviceRegistry::new());
    if let Err(e) = registry.load_from_db(&pool).await {
        tracing::warn!(error = %e, "failed to preload device registry from db");
    }

    let (mqtt_handle, eventloop) = create_client(&config);
    let (events, _) = broadcast::channel(512);

    let history_manager = Manager::new(config.database_url.clone(), Runtime::Tokio1);
    let history_pool = Pool::builder(history_manager)
        .max_size(2)
        .build()
        .expect("failed to create history database pool");
    // Query reads do not share the control pool or the admission pool above.
    let history_query_manager = Manager::new(config.database_url.clone(), Runtime::Tokio1);
    let history_query_pool = Pool::builder(history_query_manager)
        .max_size(capabilities::history_query::HISTORY_QUERY_POOL_SIZE)
        .build()
        .expect("failed to create history query pool");
    let capabilities = Arc::new(CapabilityService::new(pool.clone(), history_pool));
    capabilities.spawn_freshness_loop();
    capabilities.spawn_history_loop();
    retention::spawn(pool.clone());

    let state = AppState {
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
        mqtt: mqtt_handle,
        events,
        health: Arc::new(HealthFlags::default()),
        identity,
        convex_site_url: config.convex_site_url.clone(),
        convex,
        lan_ip: lan_ip.clone(),
        capability_watches: Arc::default(),
        pairing_runs: Arc::default(),
        local_sessions: Arc::default(),
        account_verifier,
        updater: Arc::new(SocketUpdater::new(config.updater_socket.clone())),
    };

    spawn_mqtt_loop(state.clone(), eventloop);
    spawn_relay_loop(state.clone());

    let initial_tls = if config.tls_enabled {
        match tls::load_server_config(
            &state.db,
            config.tls_cert_path.as_deref(),
            config.tls_key_path.as_deref(),
            &config.tls_extra_sans,
        )
        .await
        {
            Ok(material) => Some(material.config),
            Err(error) => {
                warn!(%error, "failed to enable TLS; serving HTTP only");
                None
            }
        }
    } else {
        tls::warn_if_disabled();
        None
    };
    let shared_tls: listen::SharedTls = std::sync::Arc::new(std::sync::RwLock::new(initial_tls));
    let operator_files = config.tls_cert_path.is_some();
    if config.tls_enabled {
        tls_sync::spawn_tls_sync(state.clone(), shared_tls.clone(), operator_files);
    }

    let app = api::router::router(state);
    let listener = tokio::net::TcpListener::bind(&config.listen_addr)
        .await
        .unwrap_or_else(|e| panic!("failed to bind {}: {e}", config.listen_addr));

    listen::serve(listener, app, shared_tls)
        .await
        .expect("server error");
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
