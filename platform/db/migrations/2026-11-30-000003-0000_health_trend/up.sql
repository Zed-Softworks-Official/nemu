-- The Health trend (NEM-231): 24 hours of the Controller's own health. It is
-- not History: it stays out of the History budget, Home backups, and Rollback
-- snapshots, and Core prunes it after 24 hours.
CREATE TABLE health_trend_samples (
    sampled_at timestamptz PRIMARY KEY,
    cpu_percent double precision,
    cpu_temperature_celsius double precision,
    memory_used_bytes bigint,
    disk_used_bytes bigint
);

CREATE TABLE health_trend_service_events (
    id bigserial PRIMARY KEY,
    service text NOT NULL,
    status text NOT NULL,
    changed_at timestamptz NOT NULL,
    -- A retried write or a journal restore adds nothing new.
    UNIQUE (service, status, changed_at)
);

CREATE INDEX health_trend_service_events_changed_at
    ON health_trend_service_events (changed_at);
