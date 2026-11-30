-- Recreates the table empty: dropped codes cannot come back.
CREATE TABLE pairing_codes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code_hash VARCHAR(128) NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    code VARCHAR(16),
    attempts INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX pairing_codes_expires_at_idx ON pairing_codes (expires_at);
