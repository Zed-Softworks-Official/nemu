use std::collections::HashMap;

use chrono::{DateTime, Utc};
use diesel::prelude::*;
use diesel::sql_types::Varchar;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use uuid::Uuid;

use super::model::{
    AccountRef, Action, Automation, AutomationDeleted, AutomationInput, AutomationList,
    AutomationReply, AutomationRunSummary, AutomationSummary, Condition, NeedsAttention,
    RemovedDevice, Trigger, TriggerKind,
};
use super::time_triggers;
use super::validate::{self, Context, KnownDevice, MAX_AUTOMATIONS};
use crate::audit::{self, AuditKind, AuditWrite};
use crate::cache::{CacheKey, Namespace, Stale};
use crate::caller::AuthenticatedClient;
use crate::db::models::Member;
use crate::db::schema::{automations, devices};
use crate::devices::state_fields;
use crate::error::{Error, Result};
use crate::events::{AutomationChange, DeviceEvent};
use crate::home_location;
use crate::home_timezone;
use crate::members::require_active_member;
use crate::state::{DbPool, Home};

#[derive(
    Debug, Clone, PartialEq, Eq, Queryable, Selectable, Insertable, Serialize, Deserialize,
)]
#[diesel(table_name = automations)]
#[diesel(check_for_backend(diesel::pg::Pg))]
pub(crate) struct AutomationRow {
    pub(crate) id: Uuid,
    pub(crate) name: String,
    pub(crate) enabled: bool,
    pub(crate) needs_attention: Option<JsonValue>,
    pub(crate) created_by_account: Option<String>,
    pub(crate) created_by_name: Option<String>,
    pub(crate) last_edited_by_account: Option<String>,
    pub(crate) last_edited_by_name: Option<String>,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) updated_at: DateTime<Utc>,
    pub(crate) triggers: JsonValue,
    pub(crate) conditions: JsonValue,
    pub(crate) actions: JsonValue,
}

pub async fn list_for_client(home: &Home, auth: &AuthenticatedClient) -> Result<AutomationList> {
    require_active_member(auth)?;
    let (rows, last_runs) = home
        .cache
        .get_or_load(&CacheKey::automations(), || {
            interact(&home.db, |conn| {
                let rows = automations::table
                    .select(AutomationRow::as_select())
                    .order((diesel::dsl::sql::<Varchar>("lower(name)"), automations::id))
                    .load::<AutomationRow>(conn)?;
                Ok((rows, last_runs(conn)?))
            })
        })
        .await?;
    let names = device_names(home).await;
    let mut last_runs = last_runs;
    let automations = rows
        .into_iter()
        .map(|row| {
            let last_run = last_runs.remove(&row.id);
            let automation = to_automation(row, &names)?;
            let first_trigger = automation
                .triggers
                .first()
                .cloned()
                .ok_or_else(|| Error::internal("a stored Automation has no trigger"))?;
            Ok(AutomationSummary {
                id: automation.id,
                name: automation.name,
                enabled: automation.enabled,
                needs_attention: automation.needs_attention,
                trigger_kinds: automation.triggers.iter().map(Trigger::kind).collect(),
                first_trigger,
                condition_count: automation.conditions.len(),
                action_count: automation.actions.len(),
                last_run,
                updated_at: automation.updated_at,
            })
        })
        .collect::<Result<_>>()?;
    Ok(AutomationList { automations })
}

pub async fn get_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
    automation_id: Uuid,
) -> Result<AutomationReply> {
    require_active_member(auth)?;
    let row = home
        .cache
        .get_or_load(&CacheKey::automation(automation_id), || {
            interact(&home.db, move |conn| find(conn, automation_id))
        })
        .await?;
    reply(home, row.ok_or_else(not_found)?).await
}

pub async fn create_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
    input: AutomationInput,
) -> Result<AutomationReply> {
    let member = require_active_member(auth)?;
    let input = validated(home, input).await?;
    let actor = account_ref(&member);
    let audit_actor = auth.user_id();
    let now = home.automations.now();
    let row = interact(&home.db, move |conn| {
        conn.transaction(|conn| {
            diesel::sql_query("LOCK TABLE automations IN SHARE ROW EXCLUSIVE MODE")
                .execute(conn)?;
            let count: i64 = automations::table.count().get_result(conn)?;
            if count >= MAX_AUTOMATIONS as i64 {
                return Ok(None);
            }
            let row = diesel::insert_into(automations::table)
                .values(AutomationRow {
                    id: Uuid::new_v4(),
                    name: input.name.clone(),
                    enabled: input.enabled,
                    needs_attention: None,
                    created_by_account: actor.as_ref().map(|a| a.account_id.clone()),
                    created_by_name: actor.as_ref().and_then(|a| a.name.clone()),
                    last_edited_by_account: actor.as_ref().map(|a| a.account_id.clone()),
                    last_edited_by_name: actor.as_ref().and_then(|a| a.name.clone()),
                    created_at: now,
                    updated_at: now,
                    triggers: to_json(&input.triggers)?,
                    conditions: to_json(&input.conditions)?,
                    actions: to_json(&input.actions)?,
                })
                .returning(AutomationRow::as_returning())
                .get_result(conn)?;
            audit::insert_on(conn, &audit_record(audit_actor, "created", &row))?;
            Ok(Some(row))
        })
    })
    .await?
    .ok_or_else(|| {
        Error::conflict(
            "too_many_automations",
            format!("A Home has at most {MAX_AUTOMATIONS} Automations"),
        )
        .with_details(Some(json!({ "limit": MAX_AUTOMATIONS })))
    })?;
    changed(home, row.id, AutomationChange::Created).await;
    reply(home, row).await
}

pub async fn update_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
    automation_id: Uuid,
    input: AutomationInput,
) -> Result<AutomationReply> {
    let member = require_active_member(auth)?;
    get_existing(&home.db, automation_id).await?;
    let input = validated(home, input).await?;
    let actor = account_ref(&member);
    let audit_actor = auth.user_id();
    let saved_at = home.automations.now();
    let row = interact(&home.db, move |conn| {
        conn.transaction(|conn| {
            let row = diesel::update(automations::table.find(automation_id))
                .set((
                    automations::name.eq(&input.name),
                    automations::enabled.eq(input.enabled),
                    automations::needs_attention.eq(None::<JsonValue>),
                    automations::last_edited_by_account
                        .eq(actor.as_ref().map(|a| a.account_id.clone())),
                    automations::last_edited_by_name
                        .eq(actor.as_ref().and_then(|a| a.name.clone())),
                    automations::updated_at.eq(saved_at),
                    automations::triggers.eq(to_json(&input.triggers)?),
                    automations::conditions.eq(to_json(&input.conditions)?),
                    automations::actions.eq(to_json(&input.actions)?),
                ))
                .returning(AutomationRow::as_returning())
                .get_result(conn)
                .optional()?;
            if let Some(row) = &row {
                audit::insert_on(conn, &audit_record(audit_actor, "edited", row))?;
            }
            Ok(row)
        })
    })
    .await?
    .ok_or_else(not_found)?;
    changed(home, row.id, AutomationChange::Updated).await;
    reply(home, row).await
}

pub async fn set_enabled_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
    automation_id: Uuid,
    enabled: bool,
) -> Result<AutomationReply> {
    let member = require_active_member(auth)?;
    if enabled {
        let existing = get_existing(&home.db, automation_id).await?;
        let triggers: Vec<Trigger> = from_json(existing.triggers)?;
        check_can_run_again(home, &triggers).await?;
    }
    let actor = account_ref(&member);
    let audit_actor = auth.user_id();
    let saved_at = home.automations.now();
    let row = interact(&home.db, move |conn| {
        conn.transaction(|conn| {
            let row = diesel::update(automations::table.find(automation_id))
                .set((
                    automations::enabled.eq(enabled),
                    automations::last_edited_by_account
                        .eq(actor.as_ref().map(|a| a.account_id.clone())),
                    automations::last_edited_by_name
                        .eq(actor.as_ref().and_then(|a| a.name.clone())),
                    automations::updated_at.eq(saved_at),
                ))
                .returning(AutomationRow::as_returning())
                .get_result(conn)
                .optional()?;
            if let Some(row) = &row {
                let action = if enabled { "enabled" } else { "disabled" };
                audit::insert_on(conn, &audit_record(audit_actor, action, row))?;
            }
            Ok(row)
        })
    })
    .await?
    .ok_or_else(not_found)?;
    changed(home, row.id, AutomationChange::Updated).await;
    reply(home, row).await
}

pub async fn delete_for_client(
    home: &Home,
    auth: &AuthenticatedClient,
    automation_id: Uuid,
) -> Result<AutomationDeleted> {
    require_active_member(auth)?;
    let audit_actor = auth.user_id();
    interact(&home.db, move |conn| {
        conn.transaction(|conn| {
            let row = diesel::delete(automations::table.find(automation_id))
                .returning(AutomationRow::as_returning())
                .get_result(conn)
                .optional()?;
            if let Some(row) = &row {
                audit::insert_on(conn, &audit_record(audit_actor, "deleted", row))?;
            }
            Ok(row)
        })
    })
    .await?
    .ok_or_else(not_found)?;
    home.cache
        .forget(Stale::automation_runs(automation_id))
        .await;
    changed(home, automation_id, AutomationChange::Deleted).await;
    Ok(AutomationDeleted { automation_id })
}

pub(super) fn not_found() -> Error {
    Error::not_found(
        "automation_not_found",
        "That Automation is not in this Home",
    )
}

async fn get_existing(db: &DbPool, automation_id: Uuid) -> Result<AutomationRow> {
    interact(db, move |conn| find(conn, automation_id))
        .await?
        .ok_or_else(not_found)
}

pub(super) fn find(
    conn: &mut PgConnection,
    automation_id: Uuid,
) -> QueryResult<Option<AutomationRow>> {
    automations::table
        .find(automation_id)
        .select(AutomationRow::as_select())
        .first(conn)
        .optional()
}

pub(super) fn account_ref(member: &Member) -> Option<AccountRef> {
    member.user_id.as_ref().map(|account_id| AccountRef {
        account_id: account_id.clone(),
        name: member
            .display_name
            .clone()
            .filter(|name| !name.trim().is_empty())
            .or_else(|| Some(member.email.clone())),
    })
}

async fn validated(home: &Home, input: AutomationInput) -> Result<AutomationInput> {
    let now = Utc::now();
    let timezone_set = home_timezone::read_at(&home.db, now)
        .await?
        .timezone
        .is_some();
    let location_set = home_location::read(&home.db).await?.is_some();
    let mut devices = HashMap::new();
    for device_id in validate::device_ids(&input) {
        let Some(device) = home.registry.get(device_id).await else {
            continue;
        };
        let fields = state_fields(home, device_id).await.unwrap_or_default();
        devices.insert(
            device_id,
            KnownDevice {
                name: device.friendly_name,
                fields,
            },
        );
    }
    let input = validate::validate(
        input,
        &Context {
            timezone_set,
            location_set,
            devices,
        },
    )?;
    if input.enabled {
        check_can_run_again(home, &input.triggers).await?;
    }
    Ok(input)
}

async fn check_can_run_again(home: &Home, triggers: &[Trigger]) -> Result<()> {
    if triggers
        .iter()
        .any(|trigger| trigger.kind() != TriggerKind::OneOff)
    {
        return Ok(());
    }
    let periods = interact(&home.db, home_timezone::load_periods).await?;
    if time_triggers::one_offs_passed(triggers, &periods, home.automations.now()) {
        return Err(Error::bad_request(
            "one_off_passed",
            "This one-off's time has passed. Pick a later time to turn it on",
        ));
    }
    Ok(())
}

pub(super) fn audit_record(actor: Option<String>, action: &str, row: &AutomationRow) -> AuditWrite {
    AuditWrite {
        kind: AuditKind::AutomationChange,
        actor_user_id: actor,
        summary: format!("Automation {action}: {}", row.name),
        detail: json!({ "action": action, "automationId": row.id, "name": row.name }),
    }
}

pub(crate) async fn changed(home: &Home, automation_id: Uuid, change: AutomationChange) {
    all_changed(home, [automation_id], change).await;
}

pub(crate) async fn all_changed(
    home: &Home,
    automation_ids: impl IntoIterator<Item = Uuid>,
    change: AutomationChange,
) {
    forget(home).await;
    for automation_id in automation_ids {
        home.emit(DeviceEvent::AutomationChanged {
            automation_id,
            change,
        });
    }
}

async fn reply(home: &Home, row: AutomationRow) -> Result<AutomationReply> {
    let names = device_names(home).await;
    Ok(AutomationReply {
        automation: to_automation(row, &names)?,
    })
}

pub(super) async fn device_names(home: &Home) -> HashMap<Uuid, String> {
    home.registry
        .list()
        .await
        .into_iter()
        .map(|device| (device.id, device.friendly_name))
        .collect()
}

pub(crate) fn to_automation(
    row: AutomationRow,
    names: &HashMap<Uuid, String>,
) -> Result<Automation> {
    let rename = |device_id: &Uuid, device_name: &mut Option<String>| {
        if let Some(name) = names.get(device_id) {
            *device_name = Some(name.clone());
        }
    };
    let mut triggers: Vec<Trigger> = from_json(row.triggers)?;
    for trigger in &mut triggers {
        if let Trigger::State {
            device_id,
            device_name,
            ..
        } = trigger
        {
            rename(device_id, device_name);
        }
    }
    let mut conditions: Vec<Condition> = from_json(row.conditions)?;
    for condition in &mut conditions {
        if let Condition::State {
            device_id,
            device_name,
            ..
        } = condition
        {
            rename(device_id, device_name);
        }
    }
    let mut actions: Vec<Action> = from_json(row.actions)?;
    for action in &mut actions {
        rename(&action.device_id, &mut action.device_name);
    }
    let needs_attention: Option<NeedsAttention> = row.needs_attention.map(from_json).transpose()?;
    let account = |account: Option<String>, name: Option<String>| {
        account.map(|account_id| AccountRef { account_id, name })
    };
    Ok(Automation {
        id: row.id,
        name: row.name,
        enabled: row.enabled,
        needs_attention,
        created_by: account(row.created_by_account, row.created_by_name),
        last_edited_by: account(row.last_edited_by_account, row.last_edited_by_name),
        created_at: row.created_at,
        updated_at: row.updated_at,
        triggers,
        conditions,
        actions,
    })
}

pub(crate) fn load_archived(conn: &mut PgConnection) -> QueryResult<Vec<AutomationRow>> {
    automations::table
        .select(AutomationRow::as_select())
        .order(automations::id)
        .load(conn)
}

pub(crate) fn merge_archived(
    current: &[AutomationRow],
    archive: &[AutomationRow],
) -> Vec<AutomationRow> {
    let mut merged = current.to_vec();
    for restored in archive {
        if !merged.iter().any(|existing| existing.id == restored.id) {
            merged.push(restored.clone());
        }
    }
    merged
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotRestored {
    pub automation_id: Uuid,
    pub name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RestoredAutomations {
    pub added: Vec<Uuid>,
    pub not_restored: Vec<NotRestored>,
}

pub(crate) fn restore_on(
    conn: &mut PgConnection,
    restored: &[AutomationRow],
) -> QueryResult<RestoredAutomations> {
    diesel::sql_query("LOCK TABLE automations IN SHARE ROW EXCLUSIVE MODE").execute(conn)?;
    let ids: Vec<Uuid> = restored.iter().map(|row| row.id).collect();
    let present: Vec<Uuid> = automations::table
        .filter(automations::id.eq_any(&ids))
        .select(automations::id)
        .load(conn)?;
    let mut missing: Vec<&AutomationRow> = restored
        .iter()
        .filter(|row| !present.contains(&row.id))
        .collect();
    missing.sort_by_key(|row| (row.created_at, row.id));
    let count: i64 = automations::table.count().get_result(conn)?;
    let room = MAX_AUTOMATIONS.saturating_sub(usize::try_from(count).unwrap_or(usize::MAX));
    let mut outcome = RestoredAutomations::default();
    for (index, row) in missing.into_iter().enumerate() {
        if index >= room {
            outcome.not_restored.push(NotRestored {
                automation_id: row.id,
                name: row.name.clone(),
            });
            continue;
        }
        diesel::insert_into(automations::table)
            .values(row)
            .execute(conn)?;
        outcome.added.push(row.id);
        let named = named_devices(row);
        let device_ids: Vec<Uuid> = named.iter().map(|device| device.device_id).collect();
        let present: Vec<Uuid> = devices::table
            .filter(devices::id.eq_any(&device_ids))
            .select(devices::id)
            .load(conn)?;
        let missing: Vec<RemovedDevice> = named
            .into_iter()
            .filter(|device| !present.contains(&device.device_id))
            .collect();
        if missing.is_empty() {
            continue;
        }
        let reason = to_json(&NeedsAttention::DeviceRemoved { devices: missing })?;
        diesel::update(automations::table.find(row.id))
            .set(automations::needs_attention.eq(Some(reason)))
            .execute(conn)?;
    }
    Ok(outcome)
}

pub(crate) async fn forget(home: &Home) {
    home.cache.forget(Namespace::Automations).await;
    home.cache.forget(CacheKey::automation_attention()).await;
}

pub(crate) async fn announce_restored(home: &Home, restored: &RestoredAutomations) {
    home.cache.forget(Namespace::AutomationRuns).await;
    all_changed(
        home,
        restored.added.iter().copied(),
        AutomationChange::Created,
    )
    .await;
}

fn named_devices(row: &AutomationRow) -> Vec<RemovedDevice> {
    let triggers: Vec<Trigger> = serde_json::from_value(row.triggers.clone()).unwrap_or_default();
    let conditions: Vec<Condition> =
        serde_json::from_value(row.conditions.clone()).unwrap_or_default();
    let actions: Vec<Action> = serde_json::from_value(row.actions.clone()).unwrap_or_default();
    let triggers = triggers.into_iter().filter_map(|trigger| match trigger {
        Trigger::State {
            device_id,
            device_name,
            ..
        } => Some((device_id, device_name)),
        _ => None,
    });
    let conditions = conditions
        .into_iter()
        .filter_map(|condition| match condition {
            Condition::State {
                device_id,
                device_name,
                ..
            } => Some((device_id, device_name)),
            _ => None,
        });
    let actions = actions
        .into_iter()
        .map(|action| (action.device_id, action.device_name));
    let mut named: Vec<RemovedDevice> = Vec::new();
    for (device_id, device_name) in triggers.chain(conditions).chain(actions) {
        if !named.iter().any(|device| device.device_id == device_id) {
            named.push(RemovedDevice {
                device_id,
                device_name: device_name.unwrap_or_default(),
            });
        }
    }
    named
}

fn last_runs(conn: &mut PgConnection) -> QueryResult<HashMap<Uuid, AutomationRunSummary>> {
    use crate::db::schema::automation_runs as runs;

    let rows = runs::table
        .distinct_on(runs::automation_id)
        .order((runs::automation_id, runs::due_at.desc(), runs::id.desc()))
        .select((
            runs::automation_id,
            runs::id,
            runs::due_at,
            runs::ran_at,
            runs::result,
            runs::skip_reason,
            runs::outcome,
        ))
        .load::<(
            Uuid,
            Uuid,
            DateTime<Utc>,
            Option<DateTime<Utc>>,
            String,
            Option<String>,
            Option<String>,
        )>(conn)?;
    Ok(rows
        .into_iter()
        .map(
            |(automation_id, id, due_at, ran_at, result, skip_reason, outcome)| {
                let summary = AutomationRunSummary {
                    id,
                    due_at,
                    ran_at,
                    result,
                    skip_reason,
                    outcome,
                };
                (automation_id, summary)
            },
        )
        .collect())
}

pub(super) fn to_json<T: Serialize>(value: &T) -> QueryResult<JsonValue> {
    serde_json::to_value(value)
        .map_err(|error| diesel::result::Error::SerializationError(Box::new(error)))
}

pub(super) fn from_json<T: DeserializeOwned>(value: JsonValue) -> Result<T> {
    serde_json::from_value(value).map_err(|error| {
        Error::internal(format!("a stored Automation does not read back: {error}"))
    })
}

pub(super) async fn interact<T: Send + 'static>(
    pool: &DbPool,
    work: impl FnOnce(&mut PgConnection) -> QueryResult<T> + Send + 'static,
) -> Result<T> {
    let conn = pool
        .get()
        .await
        .map_err(|error| Error::internal(format!("db pool error: {error}")))?;
    conn.interact(work)
        .await
        .map_err(|error| Error::internal(format!("db interact error: {error}")))?
        .map_err(|error| Error::internal(format!("Automation query failed: {error}")))
}
