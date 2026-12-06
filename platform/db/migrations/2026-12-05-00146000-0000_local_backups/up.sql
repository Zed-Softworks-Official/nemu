-- Records of local Home backups (NEM-146): an Owner saved an encrypted
-- Home backup as a file. The file itself is never kept on the Controller;
-- deleting a record doesn't touch it.
CREATE TABLE local_backups (
    id UUID PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL,
    -- The Owner who saved it, kept as they were then, so the record still
    -- says who holds the file after they leave.
    saved_by_user_id TEXT,
    saved_by_email TEXT NOT NULL,
    bytes BIGINT NOT NULL CHECK (bytes >= 0),
    platform_version TEXT NOT NULL,
    key_generation INTEGER NOT NULL CHECK (key_generation > 0)
);
