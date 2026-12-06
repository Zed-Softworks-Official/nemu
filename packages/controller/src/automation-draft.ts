/**
 * The Automation editor's model, shared by the dashboard and the mobile app:
 * the draft is the `AutomationInput` itself, and this is what each part
 * starts as. Number fields someone is typing may hold `NaN` until they are
 * numbers; `automationProblems` says so.
 */
import type {
    ActionInput,
    Automation,
    AutomationInput,
    ConditionInput,
    StateField,
    StateMatch,
    StateValue,
    TriggerInput,
    Weekday,
} from '@nemu/protocol'
import {
    type AutomationContext,
    isOutletField,
    observableFields,
    settableFields,
} from './automation-checks.ts'

export const ALL_WEEKDAYS: Weekday[] = [
    'mon',
    'tue',
    'wed',
    'thu',
    'fri',
    'sat',
    'sun',
]

/** The first value a field can take: what a new match or action starts as. */
export function firstValue(field: StateField): StateValue {
    switch (field.value.kind) {
        case 'boolean':
            return true
        case 'enum':
            return field.value.values[0] ?? ''
        case 'numeric':
            return field.value.range?.min ?? 0
    }
}

/** The Device to start a watched part on: the first that reports anything. */
function firstObserved(context: AutomationContext): {
    deviceId: string
    field: StateField | undefined
} {
    for (const [deviceId, fields] of context.fields) {
        const field = fields.find((f) => f.observable)
        if (field) return { deviceId, field }
    }
    return { deviceId: '', field: undefined }
}

export function newStatePart(
    context: AutomationContext,
    deviceId?: string
): { deviceId: string; field: string; match: StateMatch } {
    const start = deviceId
        ? { deviceId, field: observableFields(context, deviceId)[0] }
        : firstObserved(context)
    return {
        deviceId: start.deviceId,
        field: start.field?.name ?? '',
        match: {
            kind: 'equals',
            value: start.field ? firstValue(start.field) : '',
        },
    }
}

export type TriggerKindChoice = TriggerInput['kind']

/** The trigger kinds the Home's settings allow, in the order offered. */
export function triggerKinds(context: AutomationContext): TriggerKindChoice[] {
    if (context.timezone === null) return ['state']
    return context.hasLocation
        ? ['time', 'oneOff', 'sun', 'state']
        : ['time', 'oneOff', 'state']
}

export function conditionKinds(
    context: AutomationContext
): ConditionInput['kind'][] {
    return context.timezone === null
        ? ['state']
        : ['timeWindow', 'weekdays', 'state']
}

/** Today in the Home timezone, as `YYYY-MM-DD`. */
export function homeToday(timezone: string | null): string {
    return new Intl.DateTimeFormat('en-CA', {
        ...(timezone ? { timeZone: timezone } : {}),
    }).format(new Date())
}

/** Tomorrow in the Home timezone, as `YYYY-MM-DD`. */
export function homeTomorrow(timezone: string | null): string {
    const today = new Date(`${homeToday(timezone)}T00:00:00Z`)
    today.setUTCDate(today.getUTCDate() + 1)
    return today.toISOString().slice(0, 10)
}

export function newTrigger(
    kind: TriggerKindChoice,
    context: AutomationContext
): TriggerInput {
    switch (kind) {
        case 'time':
            return { kind, time: '07:00', weekdays: [...ALL_WEEKDAYS] }
        case 'oneOff':
            // Tomorrow, so a new one-off's time hasn't passed yet.
            return { kind, date: homeTomorrow(context.timezone), time: '07:00' }
        case 'sun':
            return { kind, event: 'sunset', offsetMinutes: 0 }
        case 'state':
            return { kind, ...newStatePart(context), holdMinutes: null }
    }
}

export function newCondition(
    kind: ConditionInput['kind'],
    context: AutomationContext,
    deviceId?: string
): ConditionInput {
    switch (kind) {
        case 'timeWindow':
            return {
                kind,
                start: { kind: 'time', time: '22:00' },
                end: { kind: 'time', time: '06:00' },
            }
        case 'weekdays':
            return { kind, weekdays: ['mon', 'tue', 'wed', 'thu', 'fri'] }
        case 'state':
            return { kind, ...newStatePart(context, deviceId) }
    }
}

/** An action on the first Device that accepts Commands, setting one field. */
export function newAction(
    context: AutomationContext,
    deviceId?: string
): ActionInput {
    const target =
        deviceId ??
        [...context.fields.keys()].find(
            (id) => settableFields(context, id).length > 0
        ) ??
        ''
    const [field] = settableFields(context, target)
    return {
        deviceId: target,
        payload: field ? { [field.name]: firstValue(field) } : {},
    }
}

/**
 * Sets or clears one field of an action's payload. Setting an outlet clears
 * everything else, and setting anything else clears the outlets.
 */
export function withActionField(
    payload: ActionInput['payload'],
    field: string,
    value: unknown
): ActionInput['payload'] {
    const next = { ...payload }
    if (value === undefined) {
        delete next[field]
        return next
    }
    if (isOutletField(field)) return { [field]: value }
    for (const key of Object.keys(next)) {
        if (isOutletField(key)) delete next[key]
    }
    next[field] = value
    return next
}

/** The editor's starting draft: a new Automation, or one to replace. */
export function draftFrom(
    automation: Automation | undefined,
    context: AutomationContext
): AutomationInput {
    if (!automation) {
        return {
            name: '',
            enabled: true,
            triggers: [
                newTrigger(triggerKinds(context)[0] ?? 'state', context),
            ],
            conditions: [],
            actions: [newAction(context)],
        }
    }
    // The Controller's names are for showing; an input leaves them out.
    return {
        name: automation.name,
        enabled: automation.enabled,
        triggers: automation.triggers.map((trigger) => {
            if (trigger.kind !== 'state') return trigger
            const { deviceName: _name, ...input } = trigger
            return input
        }),
        conditions: automation.conditions.map((condition) => {
            if (condition.kind !== 'state') return condition
            const { deviceName: _name, ...input } = condition
            return input
        }),
        actions: automation.actions.map(({ deviceId, payload }) => ({
            deviceId,
            payload,
        })),
    }
}

/** Newer runs first, each run once, the fresher copy winning. */
export function mergeRuns<Run extends { id: string }>(
    fresh: readonly Run[],
    older: readonly Run[]
): Run[] {
    const seen = new Set(fresh.map((run) => run.id))
    return [...fresh, ...older.filter((run) => !seen.has(run.id))]
}

/** `list` with the item at `index` replaced. */
export function replaceAt<T>(list: readonly T[], index: number, item: T): T[] {
    return list.map((other, at) => (at === index ? item : other))
}

/** `list` without the item at `index`. */
export function removeAt<T>(list: readonly T[], index: number): T[] {
    return list.filter((_, at) => at !== index)
}

/**
 * A kind picker's options, with the current kind kept on offer so an old
 * one still shows.
 */
export function kindOptions<K extends string>(
    allowed: readonly K[],
    current: K,
    labels: Record<K, string>
): { value: K; label: string }[] {
    const kinds = allowed.includes(current) ? allowed : [...allowed, current]
    return kinds.map((kind) => ({ value: kind, label: labels[kind] }))
}
