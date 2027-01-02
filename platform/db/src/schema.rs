// @generated automatically by Diesel CLI.

diesel::table! {
    access_client_approvals (id) {
        id -> Uuid,
        #[max_length = 64]
        approval_id -> Varchar,
        member_id -> Uuid,
        #[max_length = 255]
        label -> Varchar,
        signing_key -> Bytea,
        encryption_key -> Bytea,
        #[max_length = 16]
        status -> Varchar,
        created_at -> Timestamptz,
        expires_at -> Timestamptz,
        decided_at -> Nullable<Timestamptz>,
        decided_by_access_client_id -> Nullable<Uuid>,
        access_client_id -> Nullable<Uuid>,
        access_grant -> Nullable<Text>,
    }
}

diesel::table! {
    access_client_tombstones (access_client_id) {
        access_client_id -> Uuid,
        signing_key -> Bytea,
        encryption_key -> Bytea,
        revoked_at -> Timestamptz,
    }
}

diesel::table! {
    access_clients (id) {
        id -> Uuid,
        member_id -> Uuid,
        #[max_length = 255]
        label -> Varchar,
        signing_key -> Bytea,
        encryption_key -> Bytea,
        created_at -> Timestamptz,
        last_seen_at -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    audit_records (id) {
        id -> Int8,
        #[max_length = 64]
        kind -> Varchar,
        #[max_length = 255]
        actor_user_id -> Nullable<Varchar>,
        #[max_length = 512]
        summary -> Varchar,
        detail -> Jsonb,
        created_at -> Timestamptz,
    }
}

diesel::table! {
    automation_runs (id) {
        id -> Uuid,
        automation_id -> Uuid,
        started_by -> Jsonb,
        chain_depth -> Int2,
        due_at -> Timestamptz,
        ran_at -> Nullable<Timestamptz>,
        #[max_length = 16]
        result -> Varchar,
        #[max_length = 32]
        skip_reason -> Nullable<Varchar>,
        #[max_length = 16]
        outcome -> Nullable<Varchar>,
        actions -> Jsonb,
        finished_at -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    automation_trigger_marks (automation_id, trigger_id) {
        automation_id -> Uuid,
        trigger_id -> Uuid,
        fingerprint -> Jsonb,
        handled_until -> Timestamptz,
    }
}

diesel::table! {
    automations (id) {
        id -> Uuid,
        #[max_length = 100]
        name -> Varchar,
        enabled -> Bool,
        needs_attention -> Nullable<Jsonb>,
        #[max_length = 255]
        created_by_account -> Nullable<Varchar>,
        #[max_length = 255]
        created_by_name -> Nullable<Varchar>,
        #[max_length = 255]
        last_edited_by_account -> Nullable<Varchar>,
        #[max_length = 255]
        last_edited_by_name -> Nullable<Varchar>,
        created_at -> Timestamptz,
        updated_at -> Timestamptz,
        triggers -> Jsonb,
        conditions -> Jsonb,
        actions -> Jsonb,
    }
}

diesel::table! {
    backup_keys (generation) {
        generation -> Int4,
        public_key -> Bytea,
        private_key -> Bytea,
        recovery_wrap -> Nullable<Bytea>,
        created_at -> Timestamptz,
    }
}

diesel::table! {
    capability_constraint_revisions (capability_id, revision_id) {
        capability_id -> Uuid,
        #[max_length = 255]
        revision_id -> Varchar,
        declared_at -> Timestamptz,
        effective_at -> Timestamptz,
        scale -> Int2,
        bound_minimum -> Int8,
        bound_maximum -> Int8,
        resolution -> Int8,
        freshness_ms -> Int8,
        admission_maximum_observations -> Int8,
        admission_interval_ms -> Int8,
        accuracy_absolute_maximum_error -> Nullable<Int8>,
        accuracy_relative_maximum_error_ppm -> Nullable<Int4>,
    }
}

diesel::table! {
    capability_identities (id) {
        id -> Uuid,
        #[max_length = 16]
        protocol -> Varchar,
        #[max_length = 255]
        device_external_id -> Varchar,
        component_path -> Array<Nullable<Text>>,
        #[max_length = 32]
        kind -> Varchar,
        #[max_length = 16]
        physical_scope_kind -> Varchar,
        #[max_length = 255]
        physical_scope_component_id -> Varchar,
        tombstoned_at -> Nullable<Timestamptz>,
        created_at -> Timestamptz,
        updated_at -> Timestamptz,
    }
}

diesel::table! {
    capability_observation_keys (observation_id, capability_id) {
        #[max_length = 255]
        observation_id -> Varchar,
        capability_id -> Uuid,
    }
}

diesel::table! {
    capability_observations (observation_id, capability_id, observed_at) {
        #[max_length = 255]
        observation_id -> Varchar,
        capability_id -> Uuid,
        #[max_length = 32]
        kind -> Varchar,
        #[max_length = 8]
        unit -> Varchar,
        value -> Int8,
        scale -> Int2,
        #[max_length = 255]
        constraint_revision_id -> Varchar,
        schema_version -> Int2,
        #[max_length = 32]
        time_trust -> Varchar,
        observed_at -> Timestamptz,
        received_at -> Timestamptz,
        reset -> Nullable<Bool>,
    }
}

diesel::table! {
    capability_recording_bounds (capability_id) {
        capability_id -> Uuid,
        recording_since -> Timestamptz,
    }
}

diesel::table! {
    claim_window (id) {
        id -> Bool,
        opened_at -> Timestamptz,
        expires_at -> Timestamptz,
        claimed_at -> Nullable<Timestamptz>,
        #[max_length = 255]
        claimed_email -> Nullable<Varchar>,
        boot_id -> Nullable<Uuid>,
        closes_at_uptime_ms -> Nullable<Int8>,
    }
}

diesel::table! {
    cloud_backup_schedule (id) {
        id -> Bool,
        enabled -> Bool,
        backup_minute -> Int4,
        #[max_length = 16]
        last_status -> Nullable<Varchar>,
        #[max_length = 64]
        last_status_code -> Nullable<Varchar>,
        last_status_reason -> Nullable<Text>,
        last_status_at -> Nullable<Timestamptz>,
        last_success_at -> Nullable<Timestamptz>,
        nights_without_success -> Int4,
        last_night -> Nullable<Date>,
        retry_at -> Nullable<Timestamptz>,
        cleaned_generation -> Nullable<Int4>,
        rotation_retry_at -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    command_outcomes (command_id) {
        #[max_length = 255]
        command_id -> Varchar,
        device_id -> Nullable<Uuid>,
        payload -> Jsonb,
        #[max_length = 32]
        outcome -> Varchar,
        #[max_length = 64]
        error_code -> Nullable<Varchar>,
        dispatch_expires_at -> Timestamptz,
        retain_until -> Timestamptz,
        claimed_at -> Nullable<Timestamptz>,
        created_at -> Timestamptz,
        updated_at -> Timestamptz,
        chain_depth -> Int2,
    }
}

diesel::table! {
    component_rooms (device_id, component_id) {
        device_id -> Uuid,
        #[max_length = 255]
        component_id -> Varchar,
        room_id -> Uuid,
    }
}

diesel::table! {
    device_tombstones (device_id) {
        device_id -> Uuid,
        #[max_length = 16]
        protocol -> Varchar,
        #[max_length = 64]
        external_id -> Varchar,
        #[max_length = 255]
        friendly_name -> Varchar,
        #[max_length = 50]
        device_type -> Varchar,
        #[max_length = 255]
        model -> Nullable<Varchar>,
        room_id -> Nullable<Uuid>,
        component_rooms -> Jsonb,
        removed_at -> Timestamptz,
    }
}

diesel::table! {
    devices (id) {
        id -> Uuid,
        #[max_length = 64]
        external_id -> Varchar,
        #[max_length = 255]
        friendly_name -> Varchar,
        #[max_length = 50]
        device_type -> Varchar,
        #[max_length = 255]
        model -> Nullable<Varchar>,
        created_at -> Nullable<Timestamptz>,
        updated_at -> Nullable<Timestamptz>,
        room_id -> Nullable<Uuid>,
        enabled -> Bool,
        last_seen -> Nullable<Timestamptz>,
        #[max_length = 16]
        protocol -> Varchar,
    }
}

diesel::table! {
    diagnostic_events (id, received_at) {
        id -> Uuid,
        received_at -> Timestamptz,
        #[max_length = 64]
        kind -> Varchar,
        device_id -> Nullable<Uuid>,
        payload -> Jsonb,
    }
}

diesel::table! {
    energy_counter_rollups (id) {
        id -> Int8,
        capability_id -> Uuid,
        bucket_start -> Timestamptz,
        bucket_end -> Timestamptz,
        first_observed_at -> Timestamptz,
        first_value -> Int8,
        last_observed_at -> Timestamptz,
        last_value -> Int8,
        measured_energy -> Int8,
        coverage_numerator -> Int8,
        coverage_denominator -> Int8,
        #[max_length = 32]
        allocation -> Varchar,
        #[max_length = 32]
        provenance -> Varchar,
    }
}

diesel::table! {
    gauge_rollups (capability_id, bucket_start) {
        capability_id -> Uuid,
        #[max_length = 16]
        gauge_kind -> Varchar,
        bucket_start -> Timestamptz,
        bucket_end -> Timestamptz,
        scale -> Int2,
        mean_value -> Nullable<Int8>,
        observed_min -> Nullable<Int8>,
        observed_max -> Nullable<Int8>,
        coverage_ns -> Int8,
    }
}

diesel::table! {
    health_trend_samples (sampled_at) {
        sampled_at -> Timestamptz,
        cpu_percent -> Nullable<Float8>,
        cpu_temperature_celsius -> Nullable<Float8>,
        memory_used_bytes -> Nullable<Int8>,
        disk_used_bytes -> Nullable<Int8>,
    }
}

diesel::table! {
    health_trend_service_events (id) {
        id -> Int8,
        service -> Text,
        status -> Text,
        changed_at -> Timestamptz,
    }
}

diesel::table! {
    history_budget (id) {
        id -> Int2,
        budget_bytes -> Int8,
        updated_at -> Timestamptz,
    }
}

diesel::table! {
    history_gaps (id) {
        id -> Int8,
        capability_id -> Nullable<Uuid>,
        #[max_length = 32]
        reason -> Varchar,
        onset -> Timestamptz,
        until -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    history_missing_intervals (capability_id, started_at, ended_at) {
        capability_id -> Uuid,
        started_at -> Timestamptz,
        ended_at -> Timestamptz,
    }
}

diesel::table! {
    history_retention_checkpoints (capability_id, step, resolution, range_start, range_end) {
        capability_id -> Uuid,
        #[max_length = 32]
        kind -> Varchar,
        #[max_length = 16]
        step -> Varchar,
        #[max_length = 16]
        resolution -> Varchar,
        range_start -> Timestamptz,
        range_end -> Timestamptz,
        verified -> Bool,
    }
}

diesel::table! {
    home_location (singleton) {
        singleton -> Bool,
        latitude -> Float8,
        longitude -> Float8,
        updated_at -> Timestamptz,
    }
}

diesel::table! {
    home_meter_designation_periods (id) {
        id -> Uuid,
        effective_from -> Timestamptz,
        effective_until -> Nullable<Timestamptz>,
        power_capability_id -> Nullable<Uuid>,
        imported_energy_capability_id -> Nullable<Uuid>,
        exported_energy_capability_id -> Nullable<Uuid>,
        #[max_length = 16]
        protocol -> Varchar,
        #[max_length = 255]
        device_external_id -> Varchar,
        component_path -> Array<Nullable<Text>>,
        #[max_length = 16]
        physical_scope_kind -> Varchar,
        #[max_length = 255]
        physical_scope_component_id -> Varchar,
    }
}

diesel::table! {
    home_timezone_periods (effective_from) {
        #[max_length = 64]
        timezone -> Varchar,
        effective_from -> Timestamptz,
        effective_until -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    invitation_outbox (sequence) {
        sequence -> Int8,
        invitation_id -> Uuid,
        #[max_length = 255]
        email -> Varchar,
        #[max_length = 16]
        state -> Varchar,
        created_at -> Timestamptz,
        published_at -> Nullable<Timestamptz>,
        canary_published_at -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    local_backups (id) {
        id -> Uuid,
        created_at -> Timestamptz,
        saved_by_user_id -> Nullable<Text>,
        saved_by_email -> Text,
        bytes -> Int8,
        platform_version -> Text,
        key_generation -> Int4,
    }
}

diesel::table! {
    members (id) {
        id -> Uuid,
        #[max_length = 255]
        user_id -> Nullable<Varchar>,
        #[max_length = 255]
        email -> Varchar,
        #[max_length = 255]
        display_name -> Nullable<Varchar>,
        #[max_length = 32]
        role -> Varchar,
        #[max_length = 32]
        status -> Varchar,
        created_at -> Timestamptz,
    }
}

diesel::table! {
    membership_routing_outbox (sequence) {
        sequence -> Int8,
        membership_id -> Uuid,
        #[max_length = 255]
        account_id -> Varchar,
        #[max_length = 16]
        state -> Varchar,
        created_at -> Timestamptz,
        published_at -> Nullable<Timestamptz>,
        canary_published_at -> Nullable<Timestamptz>,
    }
}

diesel::table! {
    meter_epochs (id) {
        id -> Int8,
        capability_id -> Uuid,
        started_at -> Timestamptz,
        ended_at -> Nullable<Timestamptz>,
        #[max_length = 32]
        reason -> Varchar,
    }
}

diesel::table! {
    power_rollups (capability_id, bucket_start) {
        capability_id -> Uuid,
        bucket_start -> Timestamptz,
        bucket_end -> Timestamptz,
        scale -> Int2,
        mean_value -> Nullable<Int8>,
        observed_min -> Nullable<Int8>,
        observed_max -> Nullable<Int8>,
        estimated_import -> Int8,
        estimated_export -> Int8,
        coverage_ns -> Int8,
        gap_ns -> Int8,
    }
}

diesel::table! {
    relay_outcomes (access_client_id, request_id) {
        access_client_id -> Uuid,
        request_id -> Text,
        body_sha256 -> Bytea,
        response -> Nullable<Text>,
        created_at -> Timestamptz,
        retain_until -> Timestamptz,
    }
}

diesel::table! {
    relay_replay_windows (access_client_id) {
        access_client_id -> Uuid,
        highest -> Int8,
        seen -> Int8,
        updated_at -> Timestamptz,
    }
}

diesel::table! {
    rooms (id) {
        id -> Uuid,
        #[max_length = 255]
        name -> Varchar,
        sort_order -> Int4,
        created_at -> Timestamptz,
    }
}

diesel::table! {
    settings (key) {
        #[max_length = 255]
        key -> Varchar,
        value -> Jsonb,
    }
}

diesel::table! {
    update_window (singleton) {
        singleton -> Bool,
        start_time -> Time,
        end_time -> Time,
    }
}

diesel::joinable!(access_client_approvals -> members (member_id));
diesel::joinable!(access_clients -> members (member_id));
diesel::joinable!(automation_runs -> automations (automation_id));
diesel::joinable!(automation_trigger_marks -> automations (automation_id));
diesel::joinable!(capability_constraint_revisions -> capability_identities (capability_id));
diesel::joinable!(capability_observation_keys -> capability_identities (capability_id));
diesel::joinable!(capability_observations -> capability_identities (capability_id));
diesel::joinable!(capability_recording_bounds -> capability_identities (capability_id));
diesel::joinable!(command_outcomes -> devices (device_id));
diesel::joinable!(component_rooms -> devices (device_id));
diesel::joinable!(component_rooms -> rooms (room_id));
diesel::joinable!(devices -> rooms (room_id));
diesel::joinable!(energy_counter_rollups -> capability_identities (capability_id));
diesel::joinable!(gauge_rollups -> capability_identities (capability_id));
diesel::joinable!(history_gaps -> capability_identities (capability_id));
diesel::joinable!(history_missing_intervals -> capability_identities (capability_id));
diesel::joinable!(history_retention_checkpoints -> capability_identities (capability_id));
diesel::joinable!(meter_epochs -> capability_identities (capability_id));
diesel::joinable!(power_rollups -> capability_identities (capability_id));
diesel::joinable!(relay_outcomes -> access_clients (access_client_id));
diesel::joinable!(relay_replay_windows -> access_clients (access_client_id));

diesel::allow_tables_to_appear_in_same_query!(
    access_client_approvals,
    access_client_tombstones,
    access_clients,
    audit_records,
    automation_runs,
    automation_trigger_marks,
    automations,
    backup_keys,
    capability_constraint_revisions,
    capability_identities,
    capability_observation_keys,
    capability_observations,
    capability_recording_bounds,
    claim_window,
    cloud_backup_schedule,
    command_outcomes,
    component_rooms,
    device_tombstones,
    devices,
    diagnostic_events,
    energy_counter_rollups,
    gauge_rollups,
    health_trend_samples,
    health_trend_service_events,
    history_budget,
    history_gaps,
    history_missing_intervals,
    history_retention_checkpoints,
    home_location,
    home_meter_designation_periods,
    home_timezone_periods,
    invitation_outbox,
    local_backups,
    members,
    membership_routing_outbox,
    meter_epochs,
    power_rollups,
    relay_outcomes,
    relay_replay_windows,
    rooms,
    settings,
    update_window,
);
