-- How many Automation runs led to a Command (ADR-0047). A person's direct
-- control is 0. The state report that confirms the Command passes it on.
ALTER TABLE command_outcomes
    ADD COLUMN chain_depth SMALLINT NOT NULL DEFAULT 0
        CONSTRAINT command_outcomes_chain_depth_check CHECK (chain_depth BETWEEN 0 AND 255);
