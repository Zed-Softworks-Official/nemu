import {
    type ActionInput,
    AUTOMATION_LIMITS,
    type Automation,
    type AutomationInput,
    automationInputSchema,
    type ConditionInput,
    type DeviceStateFields,
    type StateField,
    type StateMatch,
    type StateValue,
    type TimePoint,
    type TriggerInput,
    type Weekday,
} from '@nemu/protocol'

/**
 * The Automation editor's model (NEM-421): what each part starts as, and
 * the same checks the Controller makes, so the editor explains a problem
 * before saving instead of after. Number fields the person is typing may
 * hold `NaN` until they are numbers.
 */

export const ALL_WEEKDAYS: Weekday[] = [
    'mon',
    'tue',
    'wed',
    'thu',
    'fri',
    'sat',
    'sun',
]

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
export const SUN_OFFSET_LIMIT = 180
export const HOLD_LIMIT = 1440

/** What the Home has set, which decides the trigger kinds on offer. */
export type EditorContext = {
    timezone: string | null
    hasLocation: boolean
    /** Each Device's state fields, by Device id. */
    fields: ReadonlyMap<string, StateField[]>
}

export function fieldsByDevice(
    devices: readonly DeviceStateFields[]
): Map<string, StateField[]> {
    return new Map(devices.map((device) => [device.deviceId, device.fields]))
}

export function observableFields(
    context: EditorContext,
    deviceId: string
): StateField[] {
    return (context.fields.get(deviceId) ?? []).filter((f) => f.observable)
}

export function settableFields(
    context: EditorContext,
    deviceId: string
): StateField[] {
    return (context.fields.get(deviceId) ?? []).filter((f) => f.settable)
}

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

/** An outlet of a strip; an action that sets one sets nothing else (NEM-426). */
export function isOutletField(name: string): boolean {
    return name.startsWith('outlet_')
}

/** The Device to start a watched part on: the first that reports anything. */
function firstObserved(context: EditorContext): {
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
    context: EditorContext,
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
export function triggerKinds(context: EditorContext): TriggerKindChoice[] {
    if (context.timezone === null) return ['state']
    return context.hasLocation
        ? ['time', 'oneOff', 'sun', 'state']
        : ['time', 'oneOff', 'state']
}

export function conditionKinds(
    context: EditorContext
): ConditionInput['kind'][] {
    return context.timezone === null
        ? ['state']
        : ['timeWindow', 'weekdays', 'state']
}

/** Today in the Home timezone, as `YYYY-MM-DD`. */
function today(timezone: string | null): string {
    return new Intl.DateTimeFormat('en-CA', {
        ...(timezone ? { timeZone: timezone } : {}),
    }).format(new Date())
}

export function newTrigger(
    kind: TriggerKindChoice,
    context: EditorContext
): TriggerInput {
    switch (kind) {
        case 'time':
            return { kind, time: '07:00', weekdays: [...ALL_WEEKDAYS] }
        case 'oneOff':
            return { kind, date: today(context.timezone), time: '07:00' }
        case 'sun':
            return { kind, event: 'sunset', offsetMinutes: 0 }
        case 'state':
            return { kind, ...newStatePart(context), holdMinutes: null }
    }
}

export function newCondition(
    kind: ConditionInput['kind'],
    context: EditorContext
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
            return { kind, ...newStatePart(context) }
    }
}

/** An action on the first Device that accepts Commands, setting one field. */
export function newAction(
    context: EditorContext,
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
    context: EditorContext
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

function usesClock(draft: AutomationInput): boolean {
    return (
        draft.triggers.some((t) => t.kind !== 'state') ||
        draft.conditions.some((c) => c.kind !== 'state')
    )
}

function usesSun(draft: AutomationInput): boolean {
    return (
        draft.triggers.some((t) => t.kind === 'sun') ||
        draft.conditions.some(
            (c) =>
                c.kind === 'timeWindow' &&
                (c.start.kind === 'sun' || c.end.kind === 'sun')
        )
    )
}

function wholeIn(value: number, min: number, max: number): boolean {
    return Number.isInteger(value) && value >= min && value <= max
}

function timeProblems(label: string, time: string): string[] {
    return TIME.test(time) ? [] : [`${label}: enter a time as HH:MM.`]
}

function offsetProblems(label: string, offset: number): string[] {
    return wholeIn(offset, -SUN_OFFSET_LIMIT, SUN_OFFSET_LIMIT)
        ? []
        : [`${label}: the offset is at most ${SUN_OFFSET_LIMIT} minutes.`]
}

function statePartProblems(
    label: string,
    part: { deviceId: string; field: string; match: StateMatch },
    context: EditorContext
): string[] {
    if (!part.deviceId) return [`${label}: choose a Device.`]
    const field = observableFields(context, part.deviceId).find(
        (f) => f.name === part.field
    )
    if (!field) return [`${label}: choose a field the Device reports.`]
    if (part.match.kind === 'equals') {
        return valueAllowed(field, part.match.value)
            ? []
            : [`${label}: choose a value ${field.name} can have.`]
    }
    if (field.value.kind !== 'numeric') {
        return [`${label}: ${field.name} isn’t a number.`]
    }
    return Number.isFinite(part.match.threshold)
        ? []
        : [`${label}: enter a number.`]
}

function valueAllowed(field: StateField, value: unknown): boolean {
    switch (field.value.kind) {
        case 'boolean':
            return typeof value === 'boolean'
        case 'enum':
            return field.value.values.includes(value as string)
        case 'numeric': {
            if (typeof value !== 'number' || !Number.isFinite(value)) {
                return false
            }
            const range = field.value.range
            return !range || (value >= range.min && value <= range.max)
        }
    }
}

function actionProblems(
    label: string,
    action: ActionInput,
    context: EditorContext
): string[] {
    if (!action.deviceId) return [`${label}: choose a Device.`]
    const entries = Object.entries(action.payload)
    if (entries.length === 0) return [`${label}: choose something to set.`]
    const settable = settableFields(context, action.deviceId)
    const found: string[] = []
    for (const [name, value] of entries) {
        const field = settable.find((f) => f.name === name)
        if (!field) {
            found.push(`${label}: the Device can’t set ${name}.`)
        } else if (!valueAllowed(field, value)) {
            const range =
                field.value.kind === 'numeric' ? field.value.range : undefined
            found.push(
                range
                    ? `${label}: ${name} must be from ${range.min} to ${range.max}.`
                    : `${label}: choose a value for ${name}.`
            )
        }
    }
    if (entries.length > 1 && entries.some(([name]) => isOutletField(name))) {
        found.push(`${label}: an outlet is set on its own.`)
    }
    return found
}

function countProblems(draft: AutomationInput): string[] {
    const found: string[] = []
    if (draft.triggers.length === 0) found.push('Add a trigger.')
    if (draft.triggers.length > AUTOMATION_LIMITS.triggers) {
        found.push(
            `An Automation can have up to ${AUTOMATION_LIMITS.triggers} triggers.`
        )
    }
    if (draft.conditions.length > AUTOMATION_LIMITS.conditions) {
        found.push(
            `An Automation can have up to ${AUTOMATION_LIMITS.conditions} conditions.`
        )
    }
    if (draft.actions.length === 0) found.push('Add an action.')
    if (draft.actions.length > AUTOMATION_LIMITS.actions) {
        found.push(
            `An Automation can have up to ${AUTOMATION_LIMITS.actions} actions.`
        )
    }
    return found
}

function triggerProblems(
    trigger: TriggerInput,
    index: number,
    context: EditorContext
): string[] {
    const label = `Trigger ${index + 1}`
    switch (trigger.kind) {
        case 'time':
            return [
                ...timeProblems(label, trigger.time),
                ...(trigger.weekdays.length === 0
                    ? [`${label}: choose at least one day.`]
                    : []),
            ]
        case 'oneOff':
            return [
                ...(DATE.test(trigger.date) &&
                !Number.isNaN(Date.parse(trigger.date))
                    ? []
                    : [`${label}: enter a date as YYYY-MM-DD.`]),
                ...timeProblems(label, trigger.time),
            ]
        case 'sun':
            return offsetProblems(label, trigger.offsetMinutes)
        case 'state':
            return [
                ...statePartProblems(label, trigger, context),
                ...(trigger.holdMinutes == null ||
                wholeIn(trigger.holdMinutes, 1, HOLD_LIMIT)
                    ? []
                    : [`${label}: hold for 1 to ${HOLD_LIMIT} whole minutes.`]),
            ]
    }
}

function pointProblems(label: string, point: TimePoint): string[] {
    return point.kind === 'time'
        ? timeProblems(label, point.time)
        : offsetProblems(label, point.offsetMinutes)
}

function conditionProblems(
    condition: ConditionInput,
    index: number,
    context: EditorContext
): string[] {
    const label = `Condition ${index + 1}`
    switch (condition.kind) {
        case 'timeWindow': {
            const same =
                condition.start.kind === 'time' &&
                condition.end.kind === 'time' &&
                condition.start.time === condition.end.time
            return [
                ...pointProblems(label, condition.start),
                ...pointProblems(label, condition.end),
                ...(same ? [`${label}: start and end must differ.`] : []),
            ]
        }
        case 'weekdays':
            return condition.weekdays.length === 0
                ? [`${label}: choose at least one day.`]
                : []
        case 'state':
            return statePartProblems(label, condition, context)
    }
}

/**
 * Everything that would stop the Controller saving this draft, in words.
 * Empty means it can be sent.
 */
export function draftProblems(
    draft: AutomationInput,
    context: EditorContext
): string[] {
    const found: string[] = []
    const name = draft.name.trim()
    if (name.length === 0) found.push('Give it a name.')
    if (name.length > 100) found.push('Names are up to 100 characters.')
    found.push(...countProblems(draft))
    if (usesClock(draft) && context.timezone === null) {
        found.push('Set the Home timezone in Settings to use times and days.')
    }
    if (usesSun(draft) && !context.hasLocation) {
        found.push(
            'Set the Home location in Settings to use sunrise and sunset.'
        )
    }
    draft.triggers.forEach((trigger, index) => {
        found.push(...triggerProblems(trigger, index, context))
    })
    draft.conditions.forEach((condition, index) => {
        found.push(...conditionProblems(condition, index, context))
    })
    draft.actions.forEach((action, index) => {
        found.push(...actionProblems(`Action ${index + 1}`, action, context))
    })
    if (found.length === 0 && !automationInputSchema.safeParse(draft).success) {
        found.push('Something in this Automation isn’t valid.')
    }
    return found
}
