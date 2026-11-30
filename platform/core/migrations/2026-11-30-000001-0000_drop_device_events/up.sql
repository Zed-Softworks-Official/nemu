-- device_events is the pre-History event log. Nothing has written it since
-- Command outcomes, Audit records, and diagnostic events moved to their own
-- tables (2026-10-18), and it has no retention, so on long-running Controllers
-- it holds gigabytes that also inflate every Updater rollback snapshot.
DROP TABLE IF EXISTS device_events;
