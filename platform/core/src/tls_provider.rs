
pub(crate) fn install() {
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
