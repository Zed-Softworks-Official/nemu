
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::{DateTime, Duration, Utc, WeekdaySet};
use diesel::prelude::*;
use serde_json::{Value as JsonValue, json};
use tokio::sync::broadcast::{self, error::TryRecvError};
use tracing::warn;
use uuid::Uuid;

use super::engine::{self, Firing, SourceFuture, Timing, TriggerSource};
use super::model::{Trigger, TriggerKind};
use super::runs::{self, RunStartedBy, SkipReason};
use super::schedule::{self, TimeTrigger};
use super::store::{self, AutomationRow, interact};
use crate::capabilities::home_calendar::TimezonePeriod;
use crate::db::schema::{automation_trigger_marks as marks, automations};
use crate::error::Result;
use crate::events::{AutomationChange, DeviceEvent};
use crate::state::Home;
use crate::{home_location, home_timezone};

const ON_TIME_SLACK: Duration = Duration::minutes(1);
const GRACE: Duration = Duration::minutes(15);
const REPASS_EVERY: Duration = Duration::minutes(1);
const MAX_DUE_PER_PASS: usize = 1_000;

#[derive(Debug, Default)]
pub(super) struct TimeTriggers {
    plan: tokio::sync::Mutex<Plan>,
}

#[derive(Debug, Default)]
struct Plan {
    events: Option<broadcast::Receiver<DeviceEvent>>,
    trusted: Option<bool>,
    next_pass: Option<DateTime<Utc>>,
}

impl TriggerSource for TimeTriggers {
    fn start(self: Arc<Self>, _home: Home) -> SourceFuture<'static> {
        Box::pin(async {})
    }

    fn tick<'a>(&'a self, home: &'a Home, now: DateTime<Utc>) -> SourceFuture<'a> {
        Box::pin(async move {
            let mut plan = self.plan.lock().await;
            let trusted = home.trustworthy_time.is_trustworthy();
            if plan
                .trusted
                .replace(trusted)
                .is_some_and(|was| was != trusted)
            {
                home.emit(DeviceEvent::AutomationAttentionChanged);
                plan.next_pass = None;
            }
            if !trusted {
                return;
            }
            let events = plan.events.get_or_insert_with(|| home.events.subscribe());
            if changed(events) {
                plan.next_pass = None;
            }
            let due = plan
                .next_pass
                .is_none_or(|at| at <= now || at > now + REPASS_EVERY);
            if !due {
                return;
            }
            plan.next_pass = match pass(home, now).await {
                Ok(next_due) => Some(next_due.map_or(now + REPASS_EVERY, |next_due| {
                    next_due.min(now + REPASS_EVERY)
                })),
                Err(error) => {
                    warn!(?error, "could not handle Automation Time triggers");
                    None
                }
            };
        })
    }
}

fn changed(events: &mut broadcast::Receiver<DeviceEvent>) -> bool {
    let mut changed = false;
    loop {
        match events.try_recv() {
            Ok(
                DeviceEvent::AutomationChanged { .. }
                | DeviceEvent::HomeTimezoneChanged
                | DeviceEvent::HomeLocationChanged,
            )
            | Err(TryRecvError::Lagged(_)) => changed = true,
            Ok(_) => {}
            Err(TryRecvError::Empty | TryRecvError::Closed) => return changed,
        }
    }
}

struct Snapshot {
    automations: Vec<AutomationRow>,
    marks: HashMap<(Uuid, Uuid), Mark>,
    periods: Vec<TimezonePeriod>,
    location: Option<schedule::HomeLocation>,
}

struct Mark {
    fingerprint: JsonValue,
    handled_until: DateTime<Utc>,
}

async fn pass(home: &Home, now: DateTime<Utc>) -> Result<Option<DateTime<Utc>>> {
    let snapshot = interact(&home.db, load).await?;
    let mut next_due: Option<DateTime<Utc>> = None;
    let mut live = HashSet::new();
    for row in &snapshot.automations {
        let triggers: Vec<Trigger> = match serde_json::from_value(row.triggers.clone()) {
            Ok(triggers) => triggers,
            Err(error) => {
                warn!(?error, automation_id = %row.id, "unreadable Automation triggers");
                continue;
            }
        };
        let stranded = one_offs_passed(&triggers, &snapshot.periods, now);
        let mut handled_any = false;
        let mut due_again = false;
        for trigger in &triggers {
            let (Some(trigger_id), Some(time_trigger)) = (trigger.id(), time_trigger(trigger))
            else {
                continue;
            };
            live.insert((row.id, trigger_id));
            let key = TriggerKey {
                automation_id: row.id,
                trigger_id,
                kind: trigger.kind(),
            };
            let fingerprint = fingerprint(trigger, snapshot.location);
            let handled_until = match snapshot.marks.get(&(row.id, trigger_id)) {
                Some(mark) if mark.fingerprint == fingerprint => mark.handled_until,
                _ => {
                    let from = stranded
                        .then(|| first_due(&time_trigger, &snapshot))
                        .flatten()
                        .map_or(now, |at| {
                            (at - Duration::seconds(1)).max(row.updated_at).min(now)
                        });
                    save_mark(home, key, fingerprint.clone(), from).await?;
                    from
                }
            };
            let due = due_times(&time_trigger, &snapshot, handled_until, now);
            if let Some(&newest) = due.last() {
                save_mark(home, key, fingerprint, newest).await?;
                handle(home, key, &due, now).await?;
                handled_any = true;
            }
            if let Some(next) = following(&time_trigger, &snapshot, now) {
                due_again = true;
                next_due = Some(next_due.map_or(next, |soonest| soonest.min(next)));
            }
        }
        let only_one_offs = triggers
            .iter()
            .all(|trigger| trigger.kind() == TriggerKind::OneOff);
        if only_one_offs && ((handled_any && !due_again) || stranded) {
            disable(home, row.id).await?;
        }
    }
    let gone: Vec<(Uuid, Uuid)> = snapshot
        .marks
        .keys()
        .filter(|key| !live.contains(*key))
        .copied()
        .collect();
    if !gone.is_empty() {
        interact(&home.db, move |conn| {
            for (automation_id, trigger_id) in gone {
                diesel::delete(marks::table.find((automation_id, trigger_id))).execute(conn)?;
            }
            Ok(())
        })
        .await?;
    }
    Ok(next_due)
}

fn load(conn: &mut PgConnection) -> QueryResult<Snapshot> {
    let automations = automations::table
        .filter(automations::enabled.eq(true))
        .select(AutomationRow::as_select())
        .load(conn)?;
    let marks = marks::table
        .select((
            marks::automation_id,
            marks::trigger_id,
            marks::fingerprint,
            marks::handled_until,
        ))
        .load::<(Uuid, Uuid, JsonValue, DateTime<Utc>)>(conn)?
        .into_iter()
        .map(|(automation_id, trigger_id, fingerprint, handled_until)| {
            (
                (automation_id, trigger_id),
                Mark {
                    fingerprint,
                    handled_until,
                },
            )
        })
        .collect();
    let periods = home_timezone::load_periods(conn)?;
    let location = home_location::load(conn)?.map(|coordinates| schedule::HomeLocation {
        latitude: coordinates.latitude,
        longitude: coordinates.longitude,
    });
    Ok(Snapshot {
        automations,
        marks,
        periods,
        location,
    })
}

#[derive(Debug, Clone, Copy)]
struct TriggerKey {
    automation_id: Uuid,
    trigger_id: Uuid,
    kind: TriggerKind,
}

fn due_times(
    trigger: &TimeTrigger,
    snapshot: &Snapshot,
    handled_until: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Vec<DateTime<Utc>> {
    let mut due = Vec::new();
    let mut after = handled_until;
    while due.len() < MAX_DUE_PER_PASS {
        match schedule::next_due(trigger, &snapshot.periods, snapshot.location, after) {
            Ok(Some(at)) if at <= now => {
                due.push(at);
                after = at;
            }
            _ => break,
        }
    }
    due
}

fn first_due(trigger: &TimeTrigger, snapshot: &Snapshot) -> Option<DateTime<Utc>> {
    following(trigger, snapshot, DateTime::<Utc>::MIN_UTC)
}

fn following(
    trigger: &TimeTrigger,
    snapshot: &Snapshot,
    now: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    schedule::next_due(trigger, &snapshot.periods, snapshot.location, now)
        .ok()
        .flatten()
}

async fn handle(
    home: &Home,
    key: TriggerKey,
    due: &[DateTime<Utc>],
    now: DateTime<Utc>,
) -> Result<()> {
    let (in_grace, missed): (Vec<_>, Vec<_>) = due.iter().partition(|at| now - **at <= GRACE);
    if let Some(&&missed) = missed.last() {
        runs::skip(
            home,
            key.automation_id,
            RunStartedBy::Trigger {
                trigger_id: key.trigger_id,
                trigger_kind: key.kind,
            },
            missed,
            engine::FIRST_RUN_DEPTH,
            SkipReason::Missed,
        )
        .await?;
    }
    if let Some(&&due_at) = in_grace.last() {
        let timing = if now - due_at <= ON_TIME_SLACK {
            Timing::OnTime
        } else {
            Timing::Late
        };
        engine::fire(
            home,
            Firing {
                automation_id: key.automation_id,
                trigger_id: key.trigger_id,
                trigger_kind: key.kind,
                due_at,
                timing,
                chain_depth: engine::FIRST_RUN_DEPTH,
            },
        )
        .await?;
    }
    Ok(())
}

async fn save_mark(
    home: &Home,
    key: TriggerKey,
    fingerprint: JsonValue,
    handled_until: DateTime<Utc>,
) -> Result<()> {
    interact(&home.db, move |conn| {
        diesel::insert_into(marks::table)
            .values((
                marks::automation_id.eq(key.automation_id),
                marks::trigger_id.eq(key.trigger_id),
                marks::fingerprint.eq(&fingerprint),
                marks::handled_until.eq(handled_until),
            ))
            .on_conflict((marks::automation_id, marks::trigger_id))
            .do_update()
            .set((
                marks::fingerprint.eq(&fingerprint),
                marks::handled_until.eq(handled_until),
            ))
            .execute(conn)
            .map(drop)
    })
    .await
}

async fn disable(home: &Home, automation_id: Uuid) -> Result<()> {
    let disabled = interact(&home.db, move |conn| {
        conn.transaction(|conn| {
            let row = diesel::update(
                automations::table
                    .find(automation_id)
                    .filter(automations::enabled.eq(true)),
            )
            .set((
                automations::enabled.eq(false),
                automations::updated_at.eq(Utc::now()),
            ))
            .returning(AutomationRow::as_returning())
            .get_result(conn)
            .optional()?;
            if let Some(row) = &row {
                crate::audit::insert_on(conn, &store::audit_record(None, "disabled", row))?;
            }
            Ok(row.is_some())
        })
    })
    .await?;
    if disabled {
        home.emit(DeviceEvent::AutomationChanged {
            automation_id,
            change: AutomationChange::Updated,
        });
    }
    Ok(())
}

fn fingerprint(trigger: &Trigger, location: Option<schedule::HomeLocation>) -> JsonValue {
    let location = match trigger {
        Trigger::Sun { .. } => location.map(|at| json!([at.latitude, at.longitude])),
        _ => None,
    };
    json!({ "trigger": trigger, "location": location })
}

pub(crate) fn one_offs_passed(
    triggers: &[Trigger],
    periods: &[TimezonePeriod],
    now: DateTime<Utc>,
) -> bool {
    !triggers.is_empty()
        && triggers.iter().all(|trigger| {
            trigger.kind() == TriggerKind::OneOff
                && time_trigger(trigger).is_some_and(|once| {
                    matches!(schedule::next_due(&once, periods, None, now), Ok(None))
                })
        })
}

fn time_trigger(trigger: &Trigger) -> Option<TimeTrigger> {
    match trigger {
        Trigger::Time { time, weekdays, .. } => Some(TimeTrigger::Weekly {
            at: time.0,
            weekdays: weekdays.iter().fold(WeekdaySet::EMPTY, |mut set, weekday| {
                set.insert((*weekday).into());
                set
            }),
        }),
        Trigger::OneOff { date, time, .. } => Some(TimeTrigger::Once {
            at: date.and_time(time.0),
        }),
        Trigger::Sun {
            event,
            offset_minutes,
            ..
        } => Some(TimeTrigger::Sun(schedule::SunTime {
            event: *event,
            offset_minutes: i32::try_from(*offset_minutes).ok()?,
        })),
        Trigger::State { .. } => None,
    }
}
