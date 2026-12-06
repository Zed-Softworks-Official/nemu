-- Cloud backup's schedule on the Controller (ADR-0050, NEM-462). One row.
-- Convex keeps the archives and whether the Home opted in; Core keeps when
-- to take them and how the last ones went, for the Owners' status and the
-- banner after 3 nights without a successful Cloud backup.
CREATE TABLE cloud_backup_schedule (
    id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    -- Minutes after midnight in the Home timezone. 03:30 by default.
    backup_minute INTEGER NOT NULL DEFAULT 210
        CHECK (backup_minute >= 0 AND backup_minute < 1440),
    last_status VARCHAR(16)
        CHECK (last_status IN ('succeeded', 'failed', 'skipped')),
    last_status_code VARCHAR(64),
    last_status_reason TEXT,
    last_status_at TIMESTAMPTZ,
    last_success_at TIMESTAMPTZ,
    -- Nights in a row whose nightly backup, and its retry, didn't succeed.
    nights_without_success INTEGER NOT NULL DEFAULT 0,
    -- The Home-timezone date whose nightly backup has started.
    last_night DATE,
    -- When the failed nightly backup is tried once more.
    retry_at TIMESTAMPTZ,
    -- The Backup key generation the Cloud backups below were last deleted
    -- under. A newer current generation owes a Cloud backup and that
    -- deletion. NULL until a Cloud backup succeeds, and after switching off.
    cleaned_generation INTEGER,
    -- When an owed rotation backup that failed is tried again.
    rotation_retry_at TIMESTAMPTZ
);

INSERT INTO cloud_backup_schedule (id) VALUES (TRUE);
