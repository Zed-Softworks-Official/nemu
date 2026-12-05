import type {
    ActionInput,
    AutomationRun,
    AutomationRunSummary,
    CommandOutcome,
    ConditionInput,
    NeedsAttention,
    RunStartedBy,
    SkipReason,
    StateMatch,
    TimePoint,
    TriggerInput,
    Weekday,
} from '@nemu/protocol'

/**
 * Plain-language summaries of Automations (NEM-421). Times in an Automation
 * are wall-clock times in the Home timezone, so they are shown as written;
 * instants (runs, edits) are shown in the Home timezone too.
 */

export const WEEKDAYS: readonly { value: Weekday; label: string }[] = [
    { value: 'mon', label: 'Mon' },
    { value: 'tue', label: 'Tue' },
    { value: 'wed', label: 'Wed' },
    { value: 'thu', label: 'Thu' },
    { value: 'fri', label: 'Fri' },
    { value: 'sat', label: 'Sat' },
    { value: 'sun', label: 'Sun' },
]

/** Looks up a Device's name; the Controller's copy wins when it sent one. */
export type DeviceNames = (deviceId: string) => string

function plural(count: number, one: string): string {
    return `${count} ${one}${count === 1 ? '' : 's'}`
}

/** "every day", or "on Mon, Tue". */
function daysText(weekdays: readonly Weekday[]): string {
    if (weekdays.length === 7) return 'every day'
    return `on ${WEEKDAYS.filter((day) => weekdays.includes(day.value))
        .map((day) => day.label)
        .join(', ')}`
}

function sunText(event: 'sunrise' | 'sunset', offsetMinutes: number): string {
    if (offsetMinutes === 0) return `at ${event}`
    const when = offsetMinutes < 0 ? 'before' : 'after'
    return `${plural(Math.abs(offsetMinutes), 'minute')} ${when} ${event}`
}

function valueText(value: unknown): string {
    return typeof value === 'string' ? value : JSON.stringify(value)
}

export function matchText(match: StateMatch): string {
    switch (match.kind) {
        case 'equals':
            return `is ${valueText(match.value)}`
        case 'above':
            return `is above ${match.threshold}`
        case 'below':
            return `is below ${match.threshold}`
    }
}

function deviceName(
    part: { deviceId: string; deviceName?: string },
    names: DeviceNames
): string {
    return part.deviceName ?? names(part.deviceId)
}

export function triggerText(
    trigger: TriggerInput & { deviceName?: string },
    names: DeviceNames
): string {
    switch (trigger.kind) {
        case 'time':
            return `At ${trigger.time} ${daysText(trigger.weekdays)}`
        case 'oneOff':
            return `Once on ${trigger.date} at ${trigger.time}`
        case 'sun': {
            const text = sunText(trigger.event, trigger.offsetMinutes)
            return text.charAt(0).toUpperCase() + text.slice(1)
        }
        case 'state': {
            const hold = trigger.holdMinutes
                ? ` for ${plural(trigger.holdMinutes, 'minute')}`
                : ''
            return `When ${deviceName(trigger, names)} ${trigger.field} ${matchText(trigger.match)}${hold}`
        }
    }
}

function timePointText(point: TimePoint): string {
    return point.kind === 'time'
        ? point.time
        : sunText(point.event, point.offsetMinutes)
}

export function conditionText(
    condition: ConditionInput & { deviceName?: string },
    names: DeviceNames
): string {
    switch (condition.kind) {
        case 'timeWindow':
            return `Between ${timePointText(condition.start)} and ${timePointText(condition.end)}`
        case 'weekdays':
            return `Only ${daysText(condition.weekdays)}`
        case 'state':
            return `${deviceName(condition, names)} ${condition.field} ${matchText(condition.match)}`
    }
}

export function actionText(
    action: ActionInput & { deviceName?: string },
    names: DeviceNames
): string {
    const values = Object.entries(action.payload)
        .map(([field, value]) => `${field} ${valueText(value)}`)
        .join(', ')
    return `Set ${deviceName(action, names)}: ${values}`
}

/** The summary line for an Automation in the list. */
export function triggersSummary(
    first: TriggerInput & { deviceName?: string },
    count: number,
    names: DeviceNames
): string {
    const more = count - 1
    return more > 0
        ? `${triggerText(first, names)}, and ${more} more ${more === 1 ? 'trigger' : 'triggers'}`
        : triggerText(first, names)
}

export function needsAttentionText(needs: NeedsAttention): string {
    switch (needs.reason) {
        case 'deviceRemoved': {
            const names = needs.devices.map((device) => device.deviceName)
            return `${names.join(', ')} ${names.length === 1 ? 'was' : 'were'} removed`
        }
        case 'homeLocationMissing':
            return 'It uses sunrise or sunset, and the Home location was cleared'
    }
}

const SKIP_REASONS: Record<SkipReason, string> = {
    conditionNotMet: 'a condition wasn’t met',
    conditionUnavailable: 'a condition’s Device couldn’t be read',
    missed: 'it was due too long ago',
    chainDepthCap: 'too many Automations set each other off',
    rateCap: 'it ran too often in one minute',
    deviceRemoved: 'a Device it uses was removed',
    homeLocationMissing: 'the Home location isn’t set',
}

/** What became of a run, in a few words. */
export function runResultText(run: AutomationRunSummary): string {
    if (run.result === 'skipped') {
        return `Skipped: ${run.skipReason ? SKIP_REASONS[run.skipReason] : 'not run'}`
    }
    const outcome = {
        pending: 'Running',
        succeeded: 'Succeeded',
        partlyFailed: 'Partly failed',
        failed: 'Failed',
    }[run.outcome ?? 'pending']
    return run.result === 'late'
        ? `Ran late, ${outcome.toLowerCase()}`
        : outcome
}

export function startedByText(
    startedBy: RunStartedBy,
    triggers: { id: string }[]
): string {
    if (startedBy.kind === 'runNow') {
        return `Run now by ${startedBy.by?.name ?? 'someone'}`
    }
    const position = triggers.findIndex(
        (trigger) => trigger.id === startedBy.triggerId
    )
    const kind = {
        time: 'time',
        oneOff: 'one-off time',
        sun: 'sun',
        state: 'Device state',
    }[startedBy.triggerKind]
    return position < 0
        ? `Started by a ${kind} trigger`
        : `Started by trigger ${position + 1} (${kind})`
}

const OUTCOMES: Record<CommandOutcome, string> = {
    pending_dispatch: 'Waiting to send',
    accepted: 'Sent',
    confirmed: 'Confirmed',
    rejected: 'Rejected',
    failed: 'Failed',
    unconfirmed: 'Not confirmed',
}

export function actionOutcomeText(
    action: AutomationRun['actions'][number]
): string {
    const outcome = OUTCOMES[action.outcome]
    return action.errorCode ? `${outcome} (${action.errorCode})` : outcome
}

/** An instant, read in the Home timezone (or the phone's while unknown). */
export function instantText(at: string, timezone: string | null): string {
    return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
        ...(timezone ? { timeZone: timezone } : {}),
    }).format(new Date(at))
}
