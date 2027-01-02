-- When the Claim window closes, in milliseconds since the boot that boot_id
-- names (NEM-597). Network time moves the wall clock but not this, so it
-- decides during that boot. Null when the host's uptime couldn't be read.
ALTER TABLE claim_window ADD COLUMN closes_at_uptime_ms BIGINT;
ALTER TABLE claim_window ADD CONSTRAINT claim_window_uptime_has_boot_check
    CHECK (closes_at_uptime_ms IS NULL OR boot_id IS NOT NULL);
