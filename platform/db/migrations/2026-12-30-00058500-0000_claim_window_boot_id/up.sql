-- The kernel's boot ID when the Claim window last opened (NEM-585). Core opens
-- a fresh window for an unclaimed Controller when it starts under another one.
ALTER TABLE claim_window ADD COLUMN boot_id UUID;
