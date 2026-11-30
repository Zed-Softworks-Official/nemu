-- Access Client approval (ADR-0039, NEM-166). An Account that already holds
-- an active Membership pairs a new Access Client by asking for approval
-- from another Access Client of the same Membership, or from an Owner.
-- Requests live here so they survive a Core restart.
--
-- `approval_id` is the waiting Access Client's credential for reading its
-- status on the LAN: 256 random bits, base64url. `id` is the request's
-- non-secret reference, which the Audit log records instead.
--
-- A request is pending for 5 minutes, then expires. On approval the new
-- Access Client is bound in the same transaction and its Access grant is
-- kept here for the waiting client to collect.
CREATE TABLE access_client_approvals (
    id UUID PRIMARY KEY,
    approval_id VARCHAR(64) NOT NULL UNIQUE,
    member_id UUID NOT NULL REFERENCES members (id) ON DELETE CASCADE,
    label VARCHAR(255) NOT NULL,
    signing_key BYTEA NOT NULL CHECK (octet_length(signing_key) = 32),
    encryption_key BYTEA NOT NULL CHECK (octet_length(encryption_key) = 32),
    status VARCHAR(16) NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
    created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    decided_at TIMESTAMPTZ,
    decided_by_access_client_id UUID,
    access_client_id UUID,
    access_grant TEXT
);

CREATE INDEX access_client_approvals_pending
    ON access_client_approvals (member_id, expires_at)
    WHERE status = 'pending';
