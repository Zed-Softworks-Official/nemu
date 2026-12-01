//! What the domain needs from the host. The binary reads it from the
//! environment and hands it to the Home it builds. Nothing in this crate
//! reads the environment itself.

use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct HomeConfig {
    /// Where the History admission journal lives.
    pub history_journal_path: PathBuf,
    /// The PostgreSQL data directory, when the host names it. Otherwise
    /// History budgeting asks PostgreSQL.
    pub postgres_data_dir: Option<PathBuf>,
}

/// The journal's file name inside a data directory.
pub const HISTORY_JOURNAL_FILE: &str = "history-admission.journal";

/// The Health trend journal's file name inside a data directory.
pub const HEALTH_TREND_JOURNAL_FILE: &str = "health-trend.journal";
