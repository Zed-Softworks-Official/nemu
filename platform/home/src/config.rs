//! What the domain needs from the host, read from the environment by the
//! binary and installed once at startup. Nothing in this crate reads the
//! environment itself.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Clone)]
pub struct HomeConfig {
    /// Where the History admission journal lives.
    pub history_journal_path: PathBuf,
    /// The PostgreSQL data directory, when the host names it. Otherwise
    /// History budgeting asks PostgreSQL.
    pub postgres_data_dir: Option<PathBuf>,
}

impl Default for HomeConfig {
    fn default() -> Self {
        Self {
            history_journal_path: PathBuf::from(".").join(HISTORY_JOURNAL_FILE),
            postgres_data_dir: None,
        }
    }
}

/// The journal's file name inside a data directory.
pub const HISTORY_JOURNAL_FILE: &str = "history-admission.journal";

static CONFIG: OnceLock<HomeConfig> = OnceLock::new();

/// Installs the process's configuration. Only the first call counts.
pub fn install(config: HomeConfig) {
    let _ = CONFIG.set(config);
}

fn current() -> &'static HomeConfig {
    CONFIG.get_or_init(HomeConfig::default)
}

pub(crate) fn history_journal_path() -> &'static Path {
    &current().history_journal_path
}

pub(crate) fn postgres_data_dir() -> Option<&'static Path> {
    current().postgres_data_dir.as_deref()
}
