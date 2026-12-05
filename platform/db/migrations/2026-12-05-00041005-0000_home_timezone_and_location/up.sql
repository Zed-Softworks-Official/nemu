-- The Home location (NEM-415): optional coarse coordinates for sunrise and
-- sunset, rounded to two decimal places (about 1 km) before they are stored.
-- It stays on the Controller and rides only in the encrypted Home backup.
-- One row at most; no row means no Home location.
CREATE TABLE home_location (
    singleton BOOLEAN PRIMARY KEY DEFAULT TRUE,
    latitude DOUBLE PRECISION NOT NULL,
    longitude DOUBLE PRECISION NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT home_location_singleton CHECK (singleton),
    CONSTRAINT home_location_latitude_range CHECK (latitude BETWEEN -90 AND 90),
    CONSTRAINT home_location_longitude_range CHECK (longitude BETWEEN -180 AND 180)
);

-- Setting the Home timezone and setting or clearing the Home location are
-- Owner-only changes, each with its own Audit kind.
ALTER TABLE audit_records DROP CONSTRAINT IF EXISTS audit_records_kind_check;
ALTER TABLE audit_records ADD CONSTRAINT audit_records_kind_check CHECK (
    kind IN (
        'membership_change',
        'access_client_paired',
        'access_client_revoked',
        'update',
        'restore',
        'device_removal',
        'automation_change',
        'history_budget_change',
        'home_meter_designation',
        'room_deletion',
        'relay_commissioning',
        'access_client_approval',
        'claim_window',
        'home_timezone_change',
        'home_location_change'
    )
);
