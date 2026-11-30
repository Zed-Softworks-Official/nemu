-- Invitation outbox (ADR-0005, NEM-135). The Controller is the only
-- Invitation authority: an Invitation is a pending Member. Every change to
-- one becomes a row here, in the same transaction as the change: creating it
-- (pending), accepting it at pairing (accepted) and deleting it before it is
-- accepted (revoked). Core signs each row with the Controller's Ed25519
-- identity key and publishes it to Convex, retrying until Convex acknowledges
-- it (`pairing::invitations`), so the invitee's app can find it by email.
--
-- Rows hold the Invitation's ID, its normalized email and its state. No role
-- or name.
CREATE TABLE invitation_outbox (
    sequence BIGSERIAL PRIMARY KEY,
    invitation_id UUID NOT NULL,
    email VARCHAR(255) NOT NULL,
    state VARCHAR(16) NOT NULL CHECK (state IN ('pending', 'revoked', 'accepted')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at TIMESTAMPTZ
);

CREATE INDEX invitation_outbox_unpublished
    ON invitation_outbox (sequence)
    WHERE published_at IS NULL;

CREATE FUNCTION enqueue_invitation() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'INSERT' AND NEW.status = 'pending' THEN
        INSERT INTO invitation_outbox (invitation_id, email, state)
        VALUES (NEW.id, NEW.email, 'pending');
    ELSIF TG_OP = 'UPDATE' AND OLD.status = 'pending' AND NEW.status <> 'pending' THEN
        INSERT INTO invitation_outbox (invitation_id, email, state)
        VALUES (OLD.id, OLD.email, CASE WHEN NEW.status = 'active' THEN 'accepted' ELSE 'revoked' END);
    ELSIF TG_OP = 'DELETE' AND OLD.status = 'pending' THEN
        INSERT INTO invitation_outbox (invitation_id, email, state)
        VALUES (OLD.id, OLD.email, 'revoked');
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER members_invitation
    AFTER INSERT OR UPDATE OR DELETE ON members
    FOR EACH ROW EXECUTE FUNCTION enqueue_invitation();
