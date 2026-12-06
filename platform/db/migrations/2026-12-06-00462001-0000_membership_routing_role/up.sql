-- Membership routing projections name the Membership's role (NEM-462), so
-- Convex can tell a Home's Owners, whose Plans decide its Cloud backup
-- entitlement (ADR-0050). The publisher reads the role when it signs. A
-- role change under an active Membership republishes it, in the same
-- transaction.
CREATE FUNCTION enqueue_membership_role_routing() RETURNS trigger AS $$
BEGIN
    IF NEW.status = 'active' AND NEW.user_id IS NOT NULL
        AND OLD.role IS DISTINCT FROM NEW.role THEN
        INSERT INTO membership_routing_outbox (membership_id, account_id, state)
        VALUES (NEW.id, NEW.user_id, 'active');
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER members_role_routing
    AFTER UPDATE OF role ON members
    FOR EACH ROW EXECUTE FUNCTION enqueue_membership_role_routing();

-- Projections Convex holds from before carry no role: republish every
-- active Membership.
INSERT INTO membership_routing_outbox (membership_id, account_id, state)
SELECT id, user_id, 'active'
FROM members
WHERE status = 'active' AND user_id IS NOT NULL
ORDER BY created_at;
