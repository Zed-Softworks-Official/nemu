/**
 * The editor's working copy of an Automation. Number fields stay text while
 * someone types, so the draft can hold what isn't valid yet. `checkDraft`
 * turns it into the `AutomationInput` the Controller takes and lists what is
 * wrong in words, with the checks the mobile app shares.
 */
import {
    type AutomationContext,
    automationProblems,
    observableFields,
    settableFields,
} from '@nemu/controller/automation-checks'
import type {
    ActionInput,
    Automation,
    AutomationInput,
    Condition,
    ConditionInput,
    StateField,
    StateMatch,
    StateValue,
    SunEvent,
    TimePoint,
    Trigger,
    TriggerInput,
    Weekday,
} from '@nemu/protocol'

export type MatchDraft = { kind: StateMatch['kind']; value: string }

export type TriggerDraft =
    | {
          key: string
          id?: string
          kind: 'time'
          time: string
          weekdays: Weekday[]
      }
    | { key: string; id?: string; kind: 'oneOff'; date: string; time: string }
    | { key: string; id?: string; kind: 'sun'; event: SunEvent; offset: string }
    | {
          key: string
          id?: string
          kind: 'state'
          deviceId: string
          field: string
          match: MatchDraft
          hold: string
      }

export type PointDraft =
    | { kind: 'time'; time: string }
    | { kind: 'sun'; event: SunEvent; offset: string }

export type ConditionDraft =
    | { key: string; kind: 'timeWindow'; start: PointDraft; end: PointDraft }
    | { key: string; kind: 'weekdays'; weekdays: Weekday[] }
    | {
          key: string
          kind: 'state'
          deviceId: string
          field: string
          match: MatchDraft
      }

/** `values` holds the fields the action sets, each as typed. */
export type ActionDraft = {
    key: string
    deviceId: string
    values: Record<string, string>
}

export type AutomationDraft = {
    name: string
    enabled: boolean
    triggers: TriggerDraft[]
    conditions: ConditionDraft[]
    actions: ActionDraft[]
}

export const ALL_WEEKDAYS: Weekday[] = [
    'mon',
    'tue',
    'wed',
    'thu',
    'fri',
    'sat',
    'sun',
]

let nextKey = 0
/** A key for a list item that keeps its identity while its siblings change. */
export function draftKey(): string {
    nextKey += 1
    return `part-${nextKey}`
}

export function newTrigger(
    kind: TriggerDraft['kind'],
    today: string
): TriggerDraft {
    const key = draftKey()
    switch (kind) {
        case 'time':
            return { key, kind, time: '07:00', weekdays: [...ALL_WEEKDAYS] }
        case 'oneOff':
            return { key, kind, date: today, time: '07:00' }
        case 'sun':
            return { key, kind, event: 'sunset', offset: '0' }
        case 'state':
            return {
                key,
                kind,
                deviceId: '',
                field: '',
                match: { kind: 'equals', value: '' },
                hold: '',
            }
    }
}

export function newCondition(kind: ConditionDraft['kind']): ConditionDraft {
    const key = draftKey()
    switch (kind) {
        case 'timeWindow':
            return {
                key,
                kind,
                start: { kind: 'time', time: '22:00' },
                end: { kind: 'time', time: '06:00' },
            }
        case 'weekdays':
            return { key, kind, weekdays: [...ALL_WEEKDAYS] }
        case 'state':
            return {
                key,
                kind,
                deviceId: '',
                field: '',
                match: { kind: 'equals', value: '' },
            }
    }
}

export function newAction(): ActionDraft {
    return { key: draftKey(), deviceId: '', values: {} }
}

export function emptyDraft(today: string): AutomationDraft {
    return {
        name: '',
        enabled: true,
        triggers: [newTrigger('time', today)],
        conditions: [],
        actions: [newAction()],
    }
}

function valueDraft(value: unknown): string {
    return String(value)
}

function matchDraft(match: StateMatch): MatchDraft {
    return match.kind === 'equals'
        ? { kind: 'equals', value: valueDraft(match.value) }
        : { kind: match.kind, value: String(match.threshold) }
}

function pointDraft(point: TimePoint): PointDraft {
    return point.kind === 'time'
        ? point
        : {
              kind: 'sun',
              event: point.event,
              offset: String(point.offsetMinutes),
          }
}

/** An Automation as the editor holds it, keeping each trigger's id. */
export function automationDraft(automation: Automation): AutomationDraft {
    return {
        name: automation.name,
        enabled: automation.enabled,
        triggers: automation.triggers.map(triggerDraft),
        conditions: automation.conditions.map(conditionDraft),
        actions: automation.actions.map((action) => ({
            key: draftKey(),
            deviceId: action.deviceId,
            values: Object.fromEntries(
                Object.entries(action.payload).map(([field, value]) => [
                    field,
                    valueDraft(value),
                ])
            ),
        })),
    }
}

function triggerDraft(trigger: Trigger): TriggerDraft {
    const key = draftKey()
    switch (trigger.kind) {
        case 'time':
            return { key, ...trigger, weekdays: [...trigger.weekdays] }
        case 'oneOff':
            return { key, ...trigger }
        case 'sun':
            return {
                key,
                id: trigger.id,
                kind: 'sun',
                event: trigger.event,
                offset: String(trigger.offsetMinutes),
            }
        case 'state':
            return {
                key,
                id: trigger.id,
                kind: 'state',
                deviceId: trigger.deviceId,
                field: trigger.field,
                match: matchDraft(trigger.match),
                hold:
                    trigger.holdMinutes === null
                        ? ''
                        : String(trigger.holdMinutes),
            }
    }
}

function conditionDraft(condition: Condition): ConditionDraft {
    const key = draftKey()
    switch (condition.kind) {
        case 'timeWindow':
            return {
                key,
                kind: 'timeWindow',
                start: pointDraft(condition.start),
                end: pointDraft(condition.end),
            }
        case 'weekdays':
            return {
                key,
                kind: 'weekdays',
                weekdays: [...condition.weekdays],
            }
        case 'state':
            return {
                key,
                kind: 'state',
                deviceId: condition.deviceId,
                field: condition.field,
                match: matchDraft(condition.match),
            }
    }
}

function numberFrom(text: string): number {
    return text.trim() === '' ? Number.NaN : Number(text)
}

/** A typed value as its field's kind; what can't be stays text, to be refused. */
function valueFrom(field: StateField | undefined, text: string): StateValue {
    switch (field?.value.kind) {
        case 'boolean':
            if (text === 'true') return true
            if (text === 'false') return false
            return text
        case 'numeric':
            return numberFrom(text)
        default:
            return text
    }
}

function matchFrom(
    context: AutomationContext,
    part: { deviceId: string; field: string; match: MatchDraft }
): StateMatch {
    const field = observableFields(context, part.deviceId).find(
        (candidate) => candidate.name === part.field
    )
    return part.match.kind === 'equals'
        ? { kind: 'equals', value: valueFrom(field, part.match.value) }
        : { kind: part.match.kind, threshold: numberFrom(part.match.value) }
}

function pointFrom(point: PointDraft): TimePoint {
    return point.kind === 'time'
        ? point
        : {
              kind: 'sun',
              event: point.event,
              offsetMinutes: numberFrom(point.offset),
          }
}

function weekdaysFrom(days: Weekday[]): Weekday[] {
    return ALL_WEEKDAYS.filter((day) => days.includes(day))
}

function triggerFrom(
    trigger: TriggerDraft,
    context: AutomationContext
): TriggerInput {
    const id = trigger.id ? { id: trigger.id } : {}
    switch (trigger.kind) {
        case 'time':
            return {
                ...id,
                kind: 'time',
                time: trigger.time,
                weekdays: weekdaysFrom(trigger.weekdays),
            }
        case 'oneOff':
            return {
                ...id,
                kind: 'oneOff',
                date: trigger.date,
                time: trigger.time,
            }
        case 'sun':
            return {
                ...id,
                kind: 'sun',
                event: trigger.event,
                offsetMinutes: numberFrom(trigger.offset),
            }
        case 'state':
            return {
                ...id,
                kind: 'state',
                deviceId: trigger.deviceId,
                field: trigger.field,
                match: matchFrom(context, trigger),
                holdMinutes:
                    trigger.hold.trim() === ''
                        ? null
                        : numberFrom(trigger.hold),
            }
    }
}

function conditionFrom(
    condition: ConditionDraft,
    context: AutomationContext
): ConditionInput {
    switch (condition.kind) {
        case 'timeWindow':
            return {
                kind: 'timeWindow',
                start: pointFrom(condition.start),
                end: pointFrom(condition.end),
            }
        case 'weekdays':
            return {
                kind: 'weekdays',
                weekdays: weekdaysFrom(condition.weekdays),
            }
        case 'state':
            return {
                kind: 'state',
                deviceId: condition.deviceId,
                field: condition.field,
                match: matchFrom(context, condition),
            }
    }
}

function actionFrom(
    action: ActionDraft,
    context: AutomationContext
): ActionInput {
    const settable = settableFields(context, action.deviceId)
    return {
        deviceId: action.deviceId,
        payload: Object.fromEntries(
            Object.entries(action.values).map(([name, text]) => [
                name,
                valueFrom(
                    settable.find((field) => field.name === name),
                    text
                ),
            ])
        ),
    }
}

/** The draft as the Controller takes it, typed values and all. */
function draftInput(
    draft: AutomationDraft,
    context: AutomationContext
): AutomationInput {
    return {
        name: draft.name.trim(),
        enabled: draft.enabled,
        triggers: draft.triggers.map((t) => triggerFrom(t, context)),
        conditions: draft.conditions.map((c) => conditionFrom(c, context)),
        actions: draft.actions.map((a) => actionFrom(a, context)),
    }
}

export type DraftCheck =
    | { input: AutomationInput; problems: [] }
    | { input: null; problems: string[] }

/** The draft as the Controller takes it, or every reason it can't be saved yet. */
export function checkDraft(
    draft: AutomationDraft,
    context: AutomationContext
): DraftCheck {
    const input = draftInput(draft, context)
    const problems = automationProblems(input, context)
    return problems.length > 0
        ? { input: null, problems }
        : { input, problems: [] }
}
