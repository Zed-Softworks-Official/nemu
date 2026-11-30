DROP TRIGGER IF EXISTS members_invitation ON members;
DROP FUNCTION IF EXISTS enqueue_invitation();
DROP TABLE IF EXISTS invitation_outbox;
