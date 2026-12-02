//! Controllers from before Local links (ADR-0044) kept a LAN TLS private
//! key on the host: Core's copy for the Updater's old HTTPS status port, and
//! the Controller's `tls/` folder. Nothing reads them now, and a private key
//! left on disk is still one to leak, so the Updater deletes them.

use std::path::Path;

const RETIRED: &[&str] = &["tls", "run/lan-tls"];

/// Deletes the retired LAN TLS folders under `controller_dir`. Runs at every
/// daemon start, so a failure is retried on the next.
pub fn delete(controller_dir: &Path) {
    for retired in RETIRED {
        let path = controller_dir.join(retired);
        match std::fs::remove_dir_all(&path) {
            Ok(()) => eprintln!(
                "updater: deleted the retired LAN TLS folder {}",
                path.display()
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => eprintln!(
                "updater: could not delete the retired LAN TLS folder {}: {error}",
                path.display()
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::test_support::TempHome;

    #[test]
    fn the_retired_lan_tls_key_is_deleted_and_nothing_else() {
        let home = TempHome::new();
        let dir = home.path();
        fs::create_dir_all(dir.join("tls")).unwrap();
        fs::write(dir.join("tls/cert.pem"), b"cert").unwrap();
        fs::write(dir.join("tls/key.pem"), b"key").unwrap();
        fs::create_dir_all(dir.join("run/lan-tls")).unwrap();
        fs::write(dir.join("run/lan-tls/lan-tls.pem"), b"cert+key").unwrap();
        fs::write(dir.join("run/lan-tls/lan-tls.next"), b"cert+key").unwrap();
        fs::write(dir.join("run/updater.sock"), b"").unwrap();
        fs::create_dir_all(dir.join("identity")).unwrap();
        fs::write(dir.join("identity/keypair"), b"private-key").unwrap();

        delete(dir);

        assert!(!dir.join("tls").exists());
        assert!(!dir.join("run/lan-tls").exists());
        assert!(dir.join("run/updater.sock").exists());
        assert_eq!(
            fs::read(dir.join("identity/keypair")).unwrap(),
            b"private-key"
        );
    }

    #[test]
    fn deleting_again_or_on_a_new_controller_is_a_no_op() {
        let home = TempHome::new();
        let dir = home.path();
        fs::create_dir_all(dir.join("tls")).unwrap();
        fs::write(dir.join("tls/key.pem"), b"key").unwrap();

        delete(dir);
        delete(dir);

        assert!(!dir.join("tls").exists());
        assert!(dir.exists());
    }
}
