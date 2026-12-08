use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use nemu_home::cache::{CacheFailure, CacheFuture, HomeCache};
use redis::AsyncConnectionConfig;
use redis::aio::MultiplexedConnection;

const CONNECT_TIMEOUT: Duration = Duration::from_millis(200);
const RESPONSE_TIMEOUT: Duration = Duration::from_millis(200);
const RECONNECT_AFTER: Duration = Duration::from_secs(1);
const SCAN_BATCH: usize = 500;

pub struct ValkeyCache {
    client: redis::Client,
    connection: Mutex<Connection>,
}

#[derive(Default)]
struct Connection {
    open: Option<MultiplexedConnection>,
    retry_at: Option<Instant>,
}

fn failure(error: impl std::fmt::Display) -> CacheFailure {
    CacheFailure(error.to_string())
}

impl ValkeyCache {
    pub fn new(url: &str) -> Result<Self, CacheFailure> {
        Ok(Self {
            client: redis::Client::open(url).map_err(failure)?,
            connection: Mutex::default(),
        })
    }

    fn state(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.connection
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    async fn connection(&self) -> Result<MultiplexedConnection, CacheFailure> {
        {
            let state = self.state();
            if let Some(open) = &state.open {
                return Ok(open.clone());
            }
            if state.retry_at.is_some_and(|at| Instant::now() < at) {
                return Err(CacheFailure("Valkey did not answer recently".to_string()));
            }
        }
        let config = AsyncConnectionConfig::new()
            .set_connection_timeout(Some(CONNECT_TIMEOUT))
            .set_response_timeout(Some(RESPONSE_TIMEOUT));
        match self
            .client
            .get_multiplexed_async_connection_with_config(&config)
            .await
        {
            Ok(open) => {
                let mut state = self.state();
                state.open = Some(open.clone());
                state.retry_at = None;
                Ok(open)
            }
            Err(error) => {
                self.state().retry_at = Some(Instant::now() + RECONNECT_AFTER);
                Err(failure(error))
            }
        }
    }

    async fn run<T: redis::FromRedisValue>(&self, command: &redis::Cmd) -> Result<T, CacheFailure> {
        let mut connection = self.connection().await?;
        match command.query_async(&mut connection).await {
            Ok(value) => Ok(value),
            Err(error) => {
                self.state().open = None;
                Err(failure(error))
            }
        }
    }

    async fn delete_matching(&self, pattern: &str) -> Result<(), CacheFailure> {
        let mut cursor: u64 = 0;
        loop {
            let (next, keys): (u64, Vec<String>) = self
                .run(
                    redis::cmd("SCAN")
                        .arg(cursor)
                        .arg("MATCH")
                        .arg(pattern)
                        .arg("COUNT")
                        .arg(SCAN_BATCH),
                )
                .await?;
            if !keys.is_empty() {
                self.run::<()>(redis::cmd("UNLINK").arg(&keys)).await?;
            }
            if next == 0 {
                return Ok(());
            }
            cursor = next;
        }
    }
}

fn prefix_pattern(prefix: &str) -> String {
    let mut pattern = String::with_capacity(prefix.len() + 1);
    for character in prefix.chars() {
        if matches!(character, '*' | '?' | '[' | ']' | '\\') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push('*');
    pattern
}

impl HomeCache for ValkeyCache {
    fn get<'a>(&'a self, key: &'a str) -> CacheFuture<'a, Option<Vec<u8>>> {
        Box::pin(async move { self.run(redis::cmd("GET").arg(key)).await })
    }

    fn set<'a>(&'a self, key: &'a str, value: &'a [u8], ttl: Duration) -> CacheFuture<'a, ()> {
        let millis = u64::try_from(ttl.as_millis()).unwrap_or(u64::MAX).max(1);
        Box::pin(async move {
            self.run(redis::cmd("SET").arg(key).arg(value).arg("PX").arg(millis))
                .await
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> CacheFuture<'a, ()> {
        Box::pin(async move { self.run(redis::cmd("UNLINK").arg(key)).await })
    }

    fn delete_prefix<'a>(&'a self, prefix: &'a str) -> CacheFuture<'a, ()> {
        Box::pin(async move { self.delete_matching(&prefix_pattern(prefix)).await })
    }

    fn clear(&self) -> CacheFuture<'_, ()> {
        Box::pin(async move { self.run(redis::cmd("FLUSHDB").arg("ASYNC")).await })
    }

    fn ping(&self) -> CacheFuture<'_, ()> {
        Box::pin(async move {
            let ping = redis::cmd("PING");
            match self.run(&ping).await {
                Ok(()) => Ok(()),
                Err(_) => self.run(&ping).await,
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static VALKEY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn valkey() -> ValkeyCache {
        let url = std::env::var("CACHE_TEST_VALKEY_URL")
            .expect("CACHE_TEST_VALKEY_URL must name a throwaway Valkey");
        ValkeyCache::new(&url).unwrap()
    }

    const HOUR: Duration = Duration::from_secs(3600);

    #[test]
    fn a_prefix_pattern_matches_glob_characters_literally() {
        assert_eq!(prefix_pattern("nemu:rooms:"), "nemu:rooms:*");
        assert_eq!(prefix_pattern("a*b?[c]\\"), "a\\*b\\?\\[c\\]\\\\*");
    }

    #[tokio::test]
    #[ignore = "needs CACHE_TEST_VALKEY_URL"]
    async fn a_running_valkey_answers_a_ping() {
        let _valkey = VALKEY.lock().await;
        assert_eq!(valkey().ping().await, Ok(()));
    }

    #[tokio::test]
    #[ignore = "needs CACHE_TEST_VALKEY_URL"]
    async fn a_ping_on_a_dropped_connection_answers_over_a_new_one() {
        let _valkey = VALKEY.lock().await;
        let cache = valkey();
        cache.ping().await.unwrap();
        let killer = valkey();
        killer
            .run::<()>(
                redis::cmd("CLIENT")
                    .arg("KILL")
                    .arg("TYPE")
                    .arg("normal")
                    .arg("SKIPME")
                    .arg("yes"),
            )
            .await
            .unwrap();

        assert_eq!(cache.ping().await, Ok(()));
    }

    #[tokio::test]
    async fn a_valkey_nobody_listens_for_does_not_answer_a_ping() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let cache = ValkeyCache::new(&format!("redis://127.0.0.1:{port}")).unwrap();
        assert!(cache.ping().await.is_err());
    }

    #[tokio::test]
    #[ignore = "needs CACHE_TEST_VALKEY_URL"]
    async fn a_value_is_kept_until_its_ttl_runs_out() {
        let _valkey = VALKEY.lock().await;
        let cache = valkey();

        cache.set("test:kept", b"Kitchen", HOUR).await.unwrap();
        cache
            .set("test:brief", b"Den", Duration::from_millis(200))
            .await
            .unwrap();

        assert_eq!(
            cache.get("test:kept").await.unwrap().as_deref(),
            Some(&b"Kitchen"[..])
        );
        assert_eq!(cache.get("test:never-set").await.unwrap(), None);
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(cache.get("test:brief").await.unwrap(), None);
        assert_eq!(
            cache.get("test:kept").await.unwrap().as_deref(),
            Some(&b"Kitchen"[..])
        );
    }

    #[tokio::test]
    #[ignore = "needs CACHE_TEST_VALKEY_URL"]
    async fn keys_are_deleted_one_at_a_time_by_prefix_or_all_at_once() {
        let _valkey = VALKEY.lock().await;
        let cache = valkey();
        for key in [
            "nemu:rooms:all",
            "nemu:rooms:1",
            "nemu:roomsy:1",
            "nemu:members:all",
        ] {
            cache.set(key, b"v", HOUR).await.unwrap();
        }
        for n in 0..(SCAN_BATCH * 2 + 7) {
            cache
                .set(&format!("nemu:history:{n}"), b"v", HOUR)
                .await
                .unwrap();
        }

        cache.delete("nemu:members:all").await.unwrap();
        assert_eq!(cache.get("nemu:members:all").await.unwrap(), None);
        cache.delete("nemu:members:all").await.unwrap();

        cache.delete_prefix("nemu:rooms:").await.unwrap();
        assert_eq!(cache.get("nemu:rooms:all").await.unwrap(), None);
        assert_eq!(cache.get("nemu:rooms:1").await.unwrap(), None);
        assert!(cache.get("nemu:roomsy:1").await.unwrap().is_some());

        cache.delete_prefix("nemu:history:").await.unwrap();
        for n in [0, SCAN_BATCH, SCAN_BATCH * 2 + 6] {
            assert_eq!(cache.get(&format!("nemu:history:{n}")).await.unwrap(), None);
        }

        cache.clear().await.unwrap();
        assert_eq!(cache.get("nemu:roomsy:1").await.unwrap(), None);
    }

    #[tokio::test]
    #[ignore = "needs CACHE_TEST_VALKEY_URL"]
    async fn an_unreachable_or_refusing_valkey_reports_failures_quickly() {
        let _valkey = VALKEY.lock().await;
        let url = std::env::var("CACHE_TEST_VALKEY_URL").unwrap();
        let wrong_password = url.replacen("://:", "://:not-", 1);
        assert_ne!(wrong_password, url, "the URL carries a password");
        let started = Instant::now();

        for cache in [
            ValkeyCache::new(&wrong_password).unwrap(),
            ValkeyCache::new("redis://:secret@127.0.0.1:1").unwrap(),
        ] {
            assert!(cache.get("k").await.is_err());
            assert!(cache.set("k", b"v", HOUR).await.is_err());
            assert!(cache.delete("k").await.is_err());
            assert!(cache.delete_prefix("k").await.is_err());
            assert!(cache.clear().await.is_err());
        }

        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
        assert!(ValkeyCache::new("not a url").is_err());
    }

    #[tokio::test]
    #[ignore = "needs CACHE_TEST_VALKEY_URL"]
    async fn a_dropped_connection_is_reopened_on_the_next_request() {
        let _valkey = VALKEY.lock().await;
        let cache = valkey();
        cache.set("test:reconnect", b"v", HOUR).await.unwrap();

        let _: Result<(), CacheFailure> = cache
            .run(
                redis::cmd("CLIENT")
                    .arg("KILL")
                    .arg("TYPE")
                    .arg("normal")
                    .arg("SKIPME")
                    .arg("no"),
            )
            .await;
        let _ = cache.get("test:reconnect").await;

        assert_eq!(
            cache.get("test:reconnect").await.unwrap().as_deref(),
            Some(&b"v"[..])
        );
    }
}
