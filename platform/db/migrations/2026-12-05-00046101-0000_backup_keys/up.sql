-- The Home's Backup keys (ADR-0050, NEM-461): one X25519 key pair per
-- generation. Every Home backup is encrypted to the newest generation's
-- public key. Core keeps every generation it made, so it can open its own
-- older backups without asking an Owner for a key.
CREATE TABLE backup_keys (
    generation INTEGER PRIMARY KEY CHECK (generation > 0),
    public_key BYTEA NOT NULL CHECK (octet_length(public_key) = 32),
    private_key BYTEA NOT NULL CHECK (octet_length(private_key) = 32),
    -- The private key wrapped to the Recovery Key's Backup-wrap derivation,
    -- or NULL while the Home has no Recovery Key to wrap it to.
    recovery_wrap BYTEA,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
