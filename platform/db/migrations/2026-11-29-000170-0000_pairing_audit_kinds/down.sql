UPDATE audit_records SET kind = 'access_client_paired' WHERE kind = 'access_client_approval';
UPDATE audit_records SET kind = 'membership_change' WHERE kind = 'claim_window';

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
        'relay_commissioning'
    )
);
