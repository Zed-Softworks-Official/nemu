-- The Update window (NEM-580): when this Controller may restart for an OS
-- update, in the Home timezone. One row at most; no row means 03:00 to 05:00.
CREATE TABLE update_window (
    singleton BOOLEAN PRIMARY KEY DEFAULT TRUE,
    start_time TIME NOT NULL,
    end_time TIME NOT NULL,
    CONSTRAINT update_window_singleton CHECK (singleton)
);

-- Changing it is an Owner-only change with its own Audit kind.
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
        'home_location_change',
        'recovery_key_replacement',
        'service_restart',
        'update_window_change'
    )
);
