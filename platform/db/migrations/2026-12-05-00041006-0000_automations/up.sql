-- Automations (NEM-416, ADR-0021): the Home's rules, run by the Controller.
-- They belong to the Home, so any Owner or Member may edit them. Triggers,
-- conditions and actions are whole ordered lists, always replaced together
-- and never queried by field, so each is one JSONB document validated in
-- Core. They stay on the Controller and ride only in the encrypted Home
-- backup.
CREATE TABLE automations (
    id UUID PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    enabled BOOLEAN NOT NULL,
    -- `{"reason": "deviceRemoved", "devices": [...]}` or
    -- `{"reason": "homeLocationMissing"}`; NULL when nothing needs attention.
    needs_attention JSONB,
    -- Account references kept as they were when the change was made, so
    -- they survive the person leaving the Home.
    created_by_account VARCHAR(255),
    created_by_name VARCHAR(255),
    last_edited_by_account VARCHAR(255),
    last_edited_by_name VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    triggers JSONB NOT NULL,
    conditions JSONB NOT NULL,
    actions JSONB NOT NULL,
    CONSTRAINT automations_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    CONSTRAINT automations_lists_check CHECK (
        jsonb_typeof(triggers) = 'array'
        AND jsonb_typeof(conditions) = 'array'
        AND jsonb_typeof(actions) = 'array'
    )
);

-- Automation runs: kept 30 days and at most 200 per Automation, pruned by the
-- retention sweep. Not in the Home backup. Deleting an Automation deletes
-- its runs.
CREATE TABLE automation_runs (
    id UUID PRIMARY KEY,
    automation_id UUID NOT NULL REFERENCES automations (id) ON DELETE CASCADE,
    -- `{"kind": "trigger", ...}` or `{"kind": "runNow", ...}`.
    started_by JSONB NOT NULL,
    chain_depth SMALLINT NOT NULL DEFAULT 0,
    due_at TIMESTAMPTZ NOT NULL,
    ran_at TIMESTAMPTZ,
    result VARCHAR(16) NOT NULL,
    skip_reason VARCHAR(32),
    outcome VARCHAR(16),
    -- One entry per action: position, Device, Command id and outcome.
    actions JSONB NOT NULL DEFAULT '[]'::jsonb,
    finished_at TIMESTAMPTZ,
    CONSTRAINT automation_runs_chain_depth_check CHECK (chain_depth BETWEEN 0 AND 255),
    CONSTRAINT automation_runs_result_check CHECK (result IN ('onTime', 'late', 'skipped')),
    CONSTRAINT automation_runs_skip_reason_check CHECK (
        skip_reason IN (
            'conditionNotMet',
            'conditionUnavailable',
            'missed',
            'chainDepthCap',
            'rateCap',
            'deviceRemoved',
            'homeLocationMissing'
        )
    ),
    CONSTRAINT automation_runs_outcome_check CHECK (
        outcome IN ('pending', 'succeeded', 'partlyFailed', 'failed')
    ),
    -- A skipped run has a reason and no outcome; any other has an outcome.
    CONSTRAINT automation_runs_skipped_check CHECK (
        (result = 'skipped') = (skip_reason IS NOT NULL)
        AND (result = 'skipped') = (outcome IS NULL)
    )
);

CREATE INDEX automation_runs_automation_due_idx
    ON automation_runs (automation_id, due_at DESC, id DESC);
CREATE INDEX automation_runs_due_at_idx ON automation_runs (due_at);
