//! The process-wide rustls provider. Core's graph compiles in both of
//! rustls's providers (reqwest and the Convex client bring aws-lc-rs, the
//! Local link crate's WebRTC stack brings ring), so rustls can't pick one
//! itself and every TLS client it builds would panic, the Convex WebSocket
//! first. Core installs aws-lc-rs before anything connects.

pub(crate) fn install() {
    // Err only when a provider is already installed, which is what we want.
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}

#[cfg(test)]
mod tests {
    #[test]
    fn tls_clients_find_a_provider_once_core_installs_it() {
        super::install();
        let _ = rustls::ClientConfig::builder();
    }
}
