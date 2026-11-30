-- Access Client approvals and the Claim window get their own Audit kinds
-- (ADR-0039). An approval request, approval, denial or expiry is not a
-- pairing, and opening or claiming through the Claim window is not an
-- ordinary Membership change. The actual pairing keeps access_client_paired.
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
        'claim_window'
    )
);
UPDATE audit_records SET kind = 'access_client_approval'
    WHERE kind = 'access_client_paired'
      AND detail->>'action' IN (
          'approval_requested', 'approval_approved', 'approval_denied', 'approval_expired'
      );
UPDATE audit_records SET kind = 'claim_window'
    WHERE kind = 'membership_change'
      AND detail->>'action' IN ('open_claim_window', 'first_owner_claim');
