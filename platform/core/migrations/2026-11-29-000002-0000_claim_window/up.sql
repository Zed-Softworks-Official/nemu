-- The Claim window (ADR-0039): the one period during which an unclaimed
-- Controller accepts a First-Owner claim. One row at most. It opens on first
-- boot with no Members and from the host (`nemu-core claim open`), and closes
-- at the first claim or when it expires.
CREATE TABLE claim_window (
    id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    opened_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    claimed_at TIMESTAMPTZ,
    claimed_email VARCHAR(255),
    CHECK (expires_at > opened_at),
    CHECK ((claimed_at IS NULL) = (claimed_email IS NULL))
);
