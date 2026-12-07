import type {
    AccountRef,
    ActionInput,
    AutomationRunSummary,
    CommandOutcome,
    ConditionInput,
    NeedsAttention,
    RunStartedBy,
    SkipReason,
    StateField,
    StateMatch,
    TimePoint,
    TriggerInput,
    TriggerKind,
    Weekday,
} from '@nemu/protocol'

export const WEEKDAYS: readonly { value: Weekday; label: string }[] = [
    { value: 'mon', label: 'Mon' },
    { value: 'tue', label: 'Tue' },
    { value: 'wed', label: 'Wed' },
    { value: 'thu', label: 'Thu' },
    { value: 'fri', label: 'Fri' },
    { value: 'sat', label: 'Sat' },
    { value: 'sun', label: 'Sun' },
]

const FIELD_LABELS: Record<string, string> = {
    state: 'On/off',
    brightness: 'Brightness',
    color_temp: 'Colour temperature',
    color: 'Colour',
    color_mode: 'Colour mode',
    contact: 'Contact',
    occupancy: 'Occupancy',
    presence: 'Presence',
    temperature: 'Temperature',
    humidity: 'Humidity',
    pressure: 'Pressure',
    illuminance: 'Light level',
    illuminance_lux: 'Light level (lux)',
    battery: 'Battery',
    battery_low: 'Battery low',
    power: 'Power',
    energy: 'Energy',
    voltage: 'Voltage',
    current: 'Current',
    position: 'Position',
    water_leak: 'Water leak',
    smoke: 'Smoke',
    vibration: 'Vibration',
    tamper: 'Tamper',
    linkquality: 'Signal strength',
}

export function fieldLabel(name: string): string {
    const known = FIELD_LABELS[name]
    if (known) return known
    const outlet = /^outlet_(.+)$/.exec(name)
    if (outlet) return `Outlet ${outlet[1]}`
    const words = name.replaceAll('_', ' ').trim()
    return words.charAt(0).toUpperCase() + words.slice(1)
}

function fieldWords(name: string): string {
    const label = fieldLabel(name)
    const second = label.charAt(1)
    return second !== second.toLowerCase()
        ? label
        : label.charAt(0).toLowerCase() + label.slice(1)
}

export type DeviceNames = (deviceId: string) => string

export type TextLookup = {
    deviceName?: DeviceNames
    fields?: ReadonlyMap<string, readonly StateField[]>
}

function deviceName(
    part: { deviceId: string; deviceName?: string },
    lookup: TextLookup
): string {
    return part.deviceName ?? lookup.deviceName?.(part.deviceId) ?? 'A Device'
}

function unitOf(
    lookup: TextLookup,
    deviceId: string,
    field: string
): string | undefined {
    const value = lookup.fields
        ?.get(deviceId)
        ?.find((candidate) => candidate.name === field)?.value
    return value?.kind === 'numeric' ? value.unit : undefined
}

const BOOLEAN_WORDS: Record<string, [string, string]> = {
    contact: ['closed', 'open'],
    occupancy: ['occupied', 'clear'],
    presence: ['present', 'away'],
    water_leak: ['detected', 'not detected'],
    smoke: ['detected', 'not detected'],
    vibration: ['detected', 'not detected'],
    tamper: ['detected', 'not detected'],
    battery_low: ['low', 'not low'],
}

export function stateValueText(
    field: string,
    value: unknown,
    unit?: string
): string {
    if (typeof value === 'boolean') {
        const [yes, no] = BOOLEAN_WORDS[field] ?? ['yes', 'no']
        return value ? yes : no
    }
    if (typeof value === 'number') {
        if (!unit) return String(value)
        return unit === '%' ? `${value}%` : `${value} ${unit}`
    }
    if (typeof value === 'string') {
        const words = /^[A-Z0-9_]+$/.test(value) ? value.toLowerCase() : value
        return words.replaceAll('_', ' ')
    }
    return JSON.stringify(value)
}

export function withUnit(label: string, field: StateField | undefined): string {
    const value = field?.value
    return value?.kind === 'numeric' && value.unit
        ? `${label} (${value.unit})`
        : label
}

export function stateValueLabel(field: string, value: unknown): string {
    return capital(stateValueText(field, value))
}

function plural(count: number, one: string): string {
    return `${count} ${one}${count === 1 ? '' : 's'}`
}

function capital(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1)
}

export function weekdaysText(days: readonly Weekday[]): string {
    return WEEKDAYS.filter(({ value }) => days.includes(value))
        .map(({ label }) => label)
        .join(', ')
}

function sunText(event: 'sunrise' | 'sunset', offsetMinutes: number): string {
    if (offsetMinutes === 0) return event
    const when = offsetMinutes < 0 ? 'before' : 'after'
    return `${plural(Math.abs(offsetMinutes), 'minute')} ${when} ${event}`
}

type Watched = { deviceId: string; field: string; match: StateMatch }

function matchText(part: Watched, lookup: TextLookup, holds: boolean): string {
    const { match, field } = part
    const unit = unitOf(lookup, part.deviceId, field)
    switch (match.kind) {
        case 'equals':
            return `is ${stateValueText(field, match.value, unit)}`
        case 'above':
            return `${holds ? 'is' : 'goes'} above ${stateValueText(field, match.threshold, unit)}`
        case 'below':
            return `${holds ? 'is' : 'goes'} below ${stateValueText(field, match.threshold, unit)}`
    }
}

type Named<T> = T & { deviceName?: string }

export function triggerText(
    trigger: Named<TriggerInput>,
    lookup: TextLookup = {}
): string {
    switch (trigger.kind) {
        case 'time':
            return trigger.weekdays.length === 7
                ? `At ${trigger.time} every day`
                : `At ${trigger.time} on ${weekdaysText(trigger.weekdays)}`
        case 'oneOff':
            return `Once on ${trigger.date} at ${trigger.time}`
        case 'sun':
            return trigger.offsetMinutes === 0
                ? `At ${trigger.event}`
                : capital(sunText(trigger.event, trigger.offsetMinutes))
        case 'state': {
            const subject = `${deviceName(trigger, lookup)} ${fieldWords(trigger.field)}`
            return trigger.holdMinutes == null
                ? `When ${subject} ${matchText(trigger, lookup, false)}`
                : `When ${subject} ${matchText(trigger, lookup, true)} for ${plural(trigger.holdMinutes, 'minute')}`
        }
    }
}

export function triggersSummary(
    first: Named<TriggerInput>,
    count: number,
    lookup: TextLookup = {}
): string {
    const more = count - 1
    return more > 0
        ? `${triggerText(first, lookup)}, and ${plural(more, 'more trigger')}`
        : triggerText(first, lookup)
}

function timePointText(point: TimePoint): string {
    return point.kind === 'time'
        ? point.time
        : sunText(point.event, point.offsetMinutes)
}

export function conditionText(
    condition: Named<ConditionInput>,
    lookup: TextLookup = {}
): string {
    switch (condition.kind) {
        case 'timeWindow':
            return `Between ${timePointText(condition.start)} and ${timePointText(condition.end)}`
        case 'weekdays':
            return condition.weekdays.length === 7
                ? 'Every day'
                : `On ${weekdaysText(condition.weekdays)}`
        case 'state':
            return `${deviceName(condition, lookup)} ${fieldWords(condition.field)} ${matchText(condition, lookup, true)}`
    }
}

export function actionText(
    action: Named<ActionInput>,
    lookup: TextLookup = {}
): string {
    const values = Object.entries(action.payload)
        .map(
            ([field, value]) =>
                `${fieldWords(field)} to ${stateValueText(field, value, unitOf(lookup, action.deviceId, field))}`
        )
        .join(', ')
    return `Set ${deviceName(action, lookup)} ${values}`
}

const SKIP_REASONS: Record<SkipReason, string> = {
    conditionNotMet: 'a condition was not met',
    conditionUnavailable: "a condition couldn't be checked",
    missed: 'it was due more than 15 minutes before the Controller could run it',
    chainDepthCap: 'it was started by too long a chain of Automations',
    rateCap: 'it ran more than 10 times in a minute',
    deviceRemoved: 'a Device it uses was removed',
    homeLocationMissing: 'the Home location is not set',
}

export function skipReasonText(reason: SkipReason): string {
    return SKIP_REASONS[reason]
}

export function runResultText(
    run: Pick<AutomationRunSummary, 'result' | 'skipReason' | 'outcome'>
): string {
    if (run.result === 'skipped') {
        return `Skipped: ${run.skipReason ? skipReasonText(run.skipReason) : 'no reason given'}`
    }
    const ran = run.result === 'onTime' ? 'Ran on time' : 'Ran late'
    switch (run.outcome) {
        case 'succeeded':
            return `${ran}, succeeded`
        case 'partlyFailed':
            return `${ran}, partly failed`
        case 'failed':
            return `${ran}, failed`
        default:
            return `${ran}, still running`
    }
}

export function accountText(account: AccountRef | null): string {
    return account?.name ?? 'Someone no longer in this Home'
}

const TRIGGER_KINDS: Record<TriggerKind, string> = {
    time: 'time',
    oneOff: 'one-off',
    sun: 'sun',
    state: 'Device state',
}

export function startedByText(
    startedBy: RunStartedBy,
    triggers: readonly { id: string }[] = []
): string {
    if (startedBy.kind === 'runNow') {
        return `Run now by ${accountText(startedBy.by)}`
    }
    const kind = TRIGGER_KINDS[startedBy.triggerKind]
    const position = triggers.findIndex(
        (trigger) => trigger.id === startedBy.triggerId
    )
    return position < 0
        ? `Started by a ${kind} trigger`
        : `Started by trigger ${position + 1} (${kind})`
}

const COMMAND_OUTCOMES: Record<CommandOutcome, string> = {
    pending_dispatch: 'Waiting to send',
    accepted: 'Sent, waiting for the Device',
    confirmed: 'Confirmed',
    rejected: 'Rejected',
    failed: 'Failed',
    unconfirmed: 'Not confirmed by the Device',
}

export function commandOutcomeText(
    outcome: CommandOutcome,
    errorCode: string | null
): string {
    const text = COMMAND_OUTCOMES[outcome]
    return errorCode ? `${text} (${errorCode})` : text
}

export function needsAttentionText(needs: NeedsAttention): string {
    return `Needs attention: ${needsAttentionReason(needs)}`
}

export function needsAttentionReason(needs: NeedsAttention): string {
    if (needs.reason === 'homeLocationMissing') {
        return 'the Home location was cleared, so sunrise and sunset are unknown. Set it in Home settings, then edit this Automation.'
    }
    const names = needs.devices.map(({ deviceName }) => deviceName)
    const listed =
        names.length === 1
            ? `${names[0]} was`
            : `${names.slice(0, -1).join(', ')} and ${names.at(-1)} were`
    return `${listed} removed. Edit the Automation to fix it.`
}

export function instantText(instant: string, timezone: string | null): string {
    const text = new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: timezone ?? 'UTC',
    }).format(new Date(instant))
    return timezone ? text : `${text} UTC`
}
