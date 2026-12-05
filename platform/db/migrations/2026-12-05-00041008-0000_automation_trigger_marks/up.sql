-- Time triggers (NEM-418): how far each Time trigger has been handled, so
-- each due time runs (or is skipped) once, across restarts. Everything due at
-- or before `handled_until` is handled. `fingerprint` is the trigger as it
-- was when Core started counting (plus the Home location for a sun
-- trigger): when it changes, the trigger counts from then on as a new one,
-- so editing a trigger never runs a due time it had before the edit.
CREATE TABLE automation_trigger_marks (
    automation_id UUID NOT NULL REFERENCES automations (id) ON DELETE CASCADE,
    trigger_id UUID NOT NULL,
    fingerprint JSONB NOT NULL,
    handled_until TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (automation_id, trigger_id)
);
