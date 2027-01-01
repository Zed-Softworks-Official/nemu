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
import { automationCopy } from './automation-text.ts'

export const ALL_WEEKDAYS: Weekday[] = [
    'mon',
    'tue',
    'wed',
    'thu',
    'fri',
    'sat',
    'sun',
]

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

function homeToday(timezone: string | null): string {
    return new Intl.DateTimeFormat('en-CA', {
        ...(timezone ? { timeZone: timezone } : {}),
    }).format(new Date())
}

function homeTomorrow(timezone: string | null): string {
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

export function mergeRuns<Run extends { id: string }>(
    fresh: readonly Run[],
    older: readonly Run[]
): Run[] {
    const seen = new Set(fresh.map((run) => run.id))
    return [...fresh, ...older.filter((run) => !seen.has(run.id))]
}

export function replaceAt<T>(list: readonly T[], index: number, item: T): T[] {
    return list.map((other, at) => (at === index ? item : other))
}

export function removeAt<T>(list: readonly T[], index: number): T[] {
    return list.filter((_, at) => at !== index)
}

export function deviceLookup(
    devices: readonly { id: string; name: string }[] | undefined,
    automation: Automation | undefined
): Pick<AutomationContext, 'deviceName' | 'hasDevice'> {
    const names = new Map(devices?.map(({ id, name }) => [id, name]))
    const saved = new Map(
        [
            ...(automation?.triggers ?? []),
            ...(automation?.conditions ?? []),
            ...(automation?.actions ?? []),
        ].flatMap((part) =>
            'deviceId' in part
                ? [[part.deviceId, part.deviceName] as const]
                : []
        )
    )
    return {
        deviceName: (id) =>
            names.get(id) ?? saved.get(id) ?? automationCopy.unknownDevice,
        hasDevice: (id) => devices === undefined || names.has(id),
    }
}

export type DeviceUse = 'watch' | 'set'

export type DeviceOption = {
    value: string
    label: string
    disabled?: boolean
}

export function deviceOptions(
    use: DeviceUse,
    selected: string,
    context: Pick<AutomationContext, 'fields' | 'deviceName' | 'hasDevice'>
): DeviceOption[] {
    const usable = use === 'watch' ? observableFields : settableFields
    const deviceIds = [...context.fields.keys()].filter(
        (id) => usable(context, id).length > 0
    )
    const options: DeviceOption[] = deviceIds
        .map((id) => ({ value: id, label: context.deviceName(id) }))
        .sort((a, b) => a.label.localeCompare(b.label))
    if (!selected || deviceIds.includes(selected)) return options
    const why = context.hasDevice(selected) ? `nothing to ${use}` : 'removed'
    return [
        ...options,
        {
            value: selected,
            label: `${context.deviceName(selected)} (${why})`,
            disabled: true,
        },
    ]
}

export function windowTime(end: boolean): string {
    return end ? '06:00' : '22:00'
}

export function kindOptions<K extends string>(
    allowed: readonly K[],
    current: K,
    labels: Record<K, string>
): { value: K; label: string }[] {
    const kinds = allowed.includes(current) ? allowed : [...allowed, current]
    return kinds.map((kind) => ({ value: kind, label: labels[kind] }))
}
