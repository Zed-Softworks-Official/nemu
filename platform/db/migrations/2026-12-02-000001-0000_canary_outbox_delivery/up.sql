-- Canary Convex delivery of the projection outboxes (ADR-0045, NEM-372).
-- A Home on Canary also publishes its Membership routing and Invitation
-- projections to the Canary Convex, which acknowledges them on its own
-- schedule. `published_at` stays production Convex's; `canary_published_at`
-- is the Canary Convex's. When a Canary registration begins, Core marks
-- every earlier row and enqueues everything current, so the Canary Convex
-- learns the Home's present state without its history.
ALTER TABLE membership_routing_outbox ADD COLUMN canary_published_at TIMESTAMPTZ;
ALTER TABLE invitation_outbox ADD COLUMN canary_published_at TIMESTAMPTZ;

CREATE INDEX membership_routing_outbox_canary_unpublished
    ON membership_routing_outbox (sequence)
    WHERE canary_published_at IS NULL;

CREATE INDEX invitation_outbox_canary_unpublished
    ON invitation_outbox (sequence)
    WHERE canary_published_at IS NULL;
