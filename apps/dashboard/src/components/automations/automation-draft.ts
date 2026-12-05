/**
 * The editor's working copy of an Automation. Number fields stay text while
 * someone types, so the draft can hold what isn't valid yet; `draftProblems`
 * says what is wrong in words, and `draftInput` turns a valid draft into the
 * `AutomationInput` the Controller takes.
 */
import {
    ApiError,
    AUTOMATION_ERROR_CODES,
    AUTOMATION_LIMITS,
    type Automation,
    type AutomationInput,
    type Condition,
    type ConditionInput,
    type StateField,
    type StateMatch,
    type StateValue,
    type SunEvent,
    type TimePoint,
    type Trigger,
    type TriggerInput,
    type Weekday,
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

/** What the Home offers the editor. */
export type DraftContext = {
    /** Each Device's state fields, by Device id. */
    fields: Map<string, StateField[]>
    deviceName: (deviceId: string) => string
    timezoneSet: boolean
    locationSet: boolean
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

/** Fields a State trigger or condition can watch. */
export function observableFields(
    context: DraftContext,
    deviceId: string
): StateField[] {
    return (context.fields.get(deviceId) ?? []).filter(
        (field) => field.observable
    )
}

/** Fields an action can set. */
export function settableFields(
    context: DraftContext,
    deviceId: string
): StateField[] {
    return (context.fields.get(deviceId) ?? []).filter(
        (field) => field.settable
    )
}

function isWholeNumber(text: string): boolean {
    return /^-?\d+$/.test(text.trim())
}

function numberIn(text: string): number | null {
    if (text.trim() === '') return null
    const value = Number(text)
    return Number.isFinite(value) ? value : null
}

/** A typed value as the field's kind, or an explanation. */
function fieldValue(
    field: StateField,
    text: string
): { value: StateValue } | { problem: string } {
    const value = field.value
    switch (value.kind) {
        case 'boolean':
            if (text === 'true') return { value: true }
            if (text === 'false') return { value: false }
            return { problem: `choose a value for ${field.name}.` }
        case 'enum':
            return value.values.includes(text)
                ? { value: text }
                : { problem: `choose a value for ${field.name}.` }
        case 'numeric': {
            const number = numberIn(text)
            if (number === null) {
                return { problem: `enter a number for ${field.name}.` }
            }
            if (
                value.range &&
                (number < value.range.min || number > value.range.max)
            ) {
                return {
                    problem: `${field.name} must be from ${value.range.min} to ${value.range.max}.`,
                }
            }
            return { value: number }
        }
    }
}

function stateMatch(
    context: DraftContext,
    deviceId: string,
    fieldName: string,
    match: MatchDraft
): { match: StateMatch } | { problem: string } {
    if (!deviceId) return { problem: 'choose a Device.' }
    const field = observableFields(context, deviceId).find(
        (candidate) => candidate.name === fieldName
    )
    if (!field) return { problem: 'choose a field to watch.' }
    if (match.kind === 'equals') {
        const parsed = fieldValue(
            // A State trigger may watch any value, not just a settable range.
            field.value.kind === 'numeric'
                ? { ...field, value: { kind: 'numeric' } }
                : field,
            match.value
        )
        return 'problem' in parsed
            ? parsed
            : { match: { kind: 'equals', value: parsed.value } }
    }
    if (field.value.kind !== 'numeric') {
        return { problem: `${field.name} is not a number.` }
    }
    const threshold = numberIn(match.value)
    if (threshold === null) {
        return { problem: `enter a number for ${field.name}.` }
    }
    return { match: { kind: match.kind, threshold } }
}

function offsetMinutes(text: string): number | null {
    if (!isWholeNumber(text)) return null
    const value = Number(text)
    return value >= -180 && value <= 180 ? value : null
}

const OFFSET_PROBLEM = 'the offset is whole minutes from -180 to 180.'

function timePoint(point: PointDraft): TimePoint | null {
    if (point.kind === 'time') return point.time ? point : null
    const offset = offsetMinutes(point.offset)
    return offset === null
        ? null
        : { kind: 'sun', event: point.event, offsetMinutes: offset }
}

type Built<T> = { value: T } | { problem: string }

function buildTrigger(
    trigger: TriggerDraft,
    context: DraftContext
): Built<TriggerInput> {
    const id = trigger.id ? { id: trigger.id } : {}
    switch (trigger.kind) {
        case 'time':
            if (!trigger.time) return { problem: 'enter a time.' }
            if (trigger.weekdays.length === 0) {
                return { problem: 'choose at least one weekday.' }
            }
            return {
                value: {
                    ...id,
                    kind: 'time',
                    time: trigger.time,
                    weekdays: ALL_WEEKDAYS.filter((day) =>
                        trigger.weekdays.includes(day)
                    ),
                },
            }
        case 'oneOff':
            if (!trigger.date || !trigger.time) {
                return { problem: 'enter a date and a time.' }
            }
            return {
                value: {
                    ...id,
                    kind: 'oneOff',
                    date: trigger.date,
                    time: trigger.time,
                },
            }
        case 'sun': {
            if (!context.locationSet) {
                return {
                    problem:
                        'sunrise and sunset need the Home location. Set it in Home settings.',
                }
            }
            const offset = offsetMinutes(trigger.offset)
            if (offset === null) return { problem: OFFSET_PROBLEM }
            return {
                value: {
                    ...id,
                    kind: 'sun',
                    event: trigger.event,
                    offsetMinutes: offset,
                },
            }
        }
        case 'state': {
            const match = stateMatch(
                context,
                trigger.deviceId,
                trigger.field,
                trigger.match
            )
            if ('problem' in match) return match
            let holdMinutes: number | null = null
            if (trigger.hold.trim() !== '') {
                const hold = Number(trigger.hold)
                if (!isWholeNumber(trigger.hold) || hold < 1 || hold > 1440) {
                    return {
                        problem: 'the hold is whole minutes from 1 to 1440.',
                    }
                }
                holdMinutes = hold
            }
            return {
                value: {
                    ...id,
                    kind: 'state',
                    deviceId: trigger.deviceId,
                    field: trigger.field,
                    match: match.match,
                    holdMinutes,
                },
            }
        }
    }
}

function buildCondition(
    condition: ConditionDraft,
    context: DraftContext
): Built<ConditionInput> {
    switch (condition.kind) {
        case 'timeWindow': {
            const usesSun =
                condition.start.kind === 'sun' || condition.end.kind === 'sun'
            if (usesSun && !context.locationSet) {
                return {
                    problem:
                        'sunrise and sunset need the Home location. Set it in Home settings.',
                }
            }
            const start = timePoint(condition.start)
            const end = timePoint(condition.end)
            if (!start || !end) {
                return {
                    problem: usesSun ? OFFSET_PROBLEM : 'enter both times.',
                }
            }
            if (
                start.kind === 'time' &&
                end.kind === 'time' &&
                start.time === end.time
            ) {
                return { problem: 'a time window needs two different times.' }
            }
            return { value: { kind: 'timeWindow', start, end } }
        }
        case 'weekdays':
            if (condition.weekdays.length === 0) {
                return { problem: 'choose at least one weekday.' }
            }
            return {
                value: {
                    kind: 'weekdays',
                    weekdays: ALL_WEEKDAYS.filter((day) =>
                        condition.weekdays.includes(day)
                    ),
                },
            }
        case 'state': {
            const match = stateMatch(
                context,
                condition.deviceId,
                condition.field,
                condition.match
            )
            if ('problem' in match) return match
            return {
                value: {
                    kind: 'state',
                    deviceId: condition.deviceId,
                    field: condition.field,
                    match: match.match,
                },
            }
        }
    }
}

function buildAction(
    action: ActionDraft,
    context: DraftContext
): Built<AutomationInput['actions'][number]> {
    if (!action.deviceId) return { problem: 'choose a Device.' }
    const settable = settableFields(context, action.deviceId)
    if (settable.length === 0) {
        return {
            problem: `${context.deviceName(action.deviceId)} can't be set.`,
        }
    }
    const names = Object.keys(action.values)
    if (names.length === 0) return { problem: 'choose something to set.' }
    if (names.length > 1 && names.some((name) => name.startsWith('outlet_'))) {
        return {
            problem:
                'an action that sets an outlet sets only that outlet. Add another action for the rest.',
        }
    }
    const payload: Record<string, StateValue> = {}
    for (const name of names) {
        const field = settable.find((candidate) => candidate.name === name)
        if (!field) return { problem: `${name} can't be set on this Device.` }
        const parsed = fieldValue(field, action.values[name] ?? '')
        if ('problem' in parsed) return parsed
        payload[name] = parsed.value
    }
    return { value: { deviceId: action.deviceId, payload } }
}

/** Whether anything in the draft runs on the Home clock. */
export function usesClock(draft: AutomationDraft): boolean {
    return (
        draft.triggers.some((trigger) => trigger.kind !== 'state') ||
        draft.conditions.some((condition) => condition.kind !== 'state')
    )
}

export type DraftCheck =
    | { input: AutomationInput; problems: [] }
    | { input: null; problems: string[] }

/** The draft as the Controller takes it, or every reason it can't be saved yet. */
export function checkDraft(
    draft: AutomationDraft,
    context: DraftContext
): DraftCheck {
    const problems: string[] = []
    const name = draft.name.trim()
    if (name === '') problems.push('Give it a name.')
    else if (name.length > 100) {
        problems.push('Names are at most 100 characters.')
    }

    const collect = <T, D>(
        parts: D[],
        label: string,
        build: (part: D) => Built<T>
    ): T[] =>
        parts.flatMap((part, index) => {
            const built = build(part)
            if ('problem' in built) {
                problems.push(`${label} ${index + 1}: ${built.problem}`)
                return []
            }
            return [built.value]
        })

    if (draft.triggers.length === 0) problems.push('Add at least one trigger.')
    const triggers = collect(draft.triggers, 'Trigger', (trigger) =>
        buildTrigger(trigger, context)
    )
    const conditions = collect(draft.conditions, 'Condition', (condition) =>
        buildCondition(condition, context)
    )
    if (draft.actions.length === 0) problems.push('Add at least one action.')
    const actions = collect(draft.actions, 'Action', (action) =>
        buildAction(action, context)
    )
    if (usesClock(draft) && !context.timezoneSet) {
        problems.push(
            'Set the Home timezone before saving a time, one-off or sun trigger, or a time window or weekday condition.'
        )
    }
    if (problems.length > 0) return { input: null, problems }
    return {
        input: { name, enabled: draft.enabled, triggers, conditions, actions },
        problems: [],
    }
}

function detailsField(
    error: ApiError
): { deviceId: string; field: string } | null {
    const details = error.details
    if (
        typeof details === 'object' &&
        details !== null &&
        'deviceId' in details &&
        'field' in details
    ) {
        return {
            deviceId: String(details.deviceId),
            field: String(details.field),
        }
    }
    return null
}

/** Why the Controller refused a save, in words. */
export function refusalText(error: unknown, context: DraftContext): string {
    if (!(error instanceof ApiError)) {
        return error instanceof Error ? error.message : String(error)
    }
    const codes = AUTOMATION_ERROR_CODES
    const at = detailsField(error)
    const device = at ? context.deviceName(at.deviceId) : 'A Device'
    switch (error.code) {
        case codes.tooManyAutomations:
            return `This Home has ${AUTOMATION_LIMITS.automations} Automations, the most it can have. Delete one to add another.`
        case codes.tooManyTriggers:
            return `An Automation can have at most ${AUTOMATION_LIMITS.triggers} triggers.`
        case codes.tooManyConditions:
            return `An Automation can have at most ${AUTOMATION_LIMITS.conditions} conditions.`
        case codes.tooManyActions:
            return `An Automation can have at most ${AUTOMATION_LIMITS.actions} actions.`
        case codes.homeTimezoneRequired:
            return 'Set the Home timezone in Home settings first.'
        case codes.homeLocationRequired:
            return 'Set the Home location in Home settings to use sunrise or sunset.'
        case codes.deviceNotFound:
            return 'A Device it uses is no longer in this Home. Choose another.'
        case codes.fieldNotObservable:
            return `${device} doesn't report ${at?.field ?? 'that field'}.`
        case codes.fieldNotNumeric:
            return `${device} ${at?.field ?? 'field'} is not a number, so it has no above or below.`
        case codes.fieldNotSettable:
            return `${device} can't set ${at?.field ?? 'that field'}.`
        case codes.valueNotAllowed:
            return `${device} doesn't accept that value for ${at?.field ?? 'that field'}.`
        case codes.notFound:
            return 'This Automation was deleted.'
        default:
            return error.message
    }
}
