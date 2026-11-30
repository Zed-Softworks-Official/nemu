-- Pairing codes are retired (NEM-167, ADR-0039). Access Clients pair by a
-- signed start and a verified Account token; only Recovery Key recovery
-- still runs CPace. Access grants, Local sessions and pinned Controller keys
-- don't depend on this table, so paired Access Clients keep working.
DROP TABLE pairing_codes;
