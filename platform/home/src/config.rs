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

/// The journal's file name inside a data directory.
pub const HISTORY_JOURNAL_FILE: &str = "history-admission.journal";

static CONFIG: OnceLock<HomeConfig> = OnceLock::new();

/// Installs the process's configuration. Only the first call counts. The
/// binary calls it before anything starts History; a read before then
/// panics instead of guessing a journal path.
pub fn install(config: HomeConfig) {
    let _ = CONFIG.set(config);
}

fn installed(cell: &OnceLock<HomeConfig>) -> &HomeConfig {
    cell.get()
        .expect("nemu_home::config::install must run before History reads its configuration")
}

pub(crate) fn history_journal_path() -> &'static Path {
    &installed(&CONFIG).history_journal_path
}

pub(crate) fn postgres_data_dir() -> Option<&'static Path> {
    installed(&CONFIG).postgres_data_dir.as_deref()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[should_panic(expected = "nemu_home::config::install")]
    fn reading_before_install_fails_loudly() {
        let cell = OnceLock::new();
        let _ = installed(&cell);
    }

    #[test]
    fn reading_after_install_returns_the_installed_config() {
        let cell = OnceLock::new();
        let _ = cell.set(HomeConfig {
            history_journal_path: PathBuf::from("/data/history-admission.journal"),
            postgres_data_dir: None,
        });
        assert_eq!(
            installed(&cell).history_journal_path,
            Path::new("/data/history-admission.journal")
        );
    }
}
