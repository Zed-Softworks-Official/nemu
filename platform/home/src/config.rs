
use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct HomeConfig {
    pub history_journal_path: PathBuf,
    pub postgres_data_dir: Option<PathBuf>,
}

pub const HISTORY_JOURNAL_FILE: &str = "history-admission.journal";

pub const HEALTH_TREND_JOURNAL_FILE: &str = "health-trend.journal";
