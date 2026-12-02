-- Core no longer serves TLS on the Home network (NEM-337): Access Clients
-- seal every request on a Local link, so the LAN certificate, its keys, its
-- extra names and the LAN hostname it was issued for are no longer read.
-- The private keys among them are deleted rather than left behind.
DELETE FROM settings
WHERE key IN (
    'tls_cert_pem',
    'tls_key_pem',
    'tls_san',
    'tls_le_cert_pem',
    'tls_le_key_pem',
    'tls_le_pending_key_pem',
    'tls_le_pending_hostname',
    'tls_lan_hostname'
);
