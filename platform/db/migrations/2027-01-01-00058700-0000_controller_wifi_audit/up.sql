-- Joining, confirming, undoing and forgetting Controller Wi-Fi (NEM-587) have an
-- Audit kind of their own.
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
        'update_window_change',
        'controller_wifi_change'
    )
);
