/**
 * How Automations read on the dashboard: one-line summaries of triggers,
 * conditions, actions, runs and needs-attention reasons. Times are wall-clock
 * values in the Home timezone, whatever timezone the browser is in.
 */
import type {
    AccountRef,
    Action,
    AutomationRunSummary,
    CommandOutcome,
    Condition,
    NeedsAttention,
    RunStartedBy,
    SkipReason,
    StateMatch,
    StateValue,
    TimePoint,
    Trigger,
    TriggerKind,
    Weekday,
} from '@nemu/protocol'

export const WEEKDAYS: { day: Weekday; label: string }[] = [
    { day: 'mon', label: 'Mon' },
    { day: 'tue', label: 'Tue' },
    { day: 'wed', label: 'Wed' },
    { day: 'thu', label: 'Thu' },
    { day: 'fri', label: 'Fri' },
    { day: 'sat', label: 'Sat' },
    { day: 'sun', label: 'Sun' },
]

export function weekdaysText(days: Weekday[]): string {
    if (days.length === 7) return 'every day'
    return WEEKDAYS.filter(({ day }) => days.includes(day))
        .map(({ label }) => label)
        .join(', ')
}

function sunText(event: 'sunrise' | 'sunset', offsetMinutes: number): string {
    if (offsetMinutes === 0) return event
    const minutes = Math.abs(offsetMinutes)
    return `${minutes} min ${offsetMinutes < 0 ? 'before' : 'after'} ${event}`
}

function valueText(value: StateValue): string {
    return String(value)
}

function matchText(match: StateMatch): string {
    switch (match.kind) {
        case 'equals':
            return `is ${valueText(match.value)}`
        case 'above':
            return `goes above ${match.threshold}`
        case 'below':
            return `goes below ${match.threshold}`
    }
}

function holdsText(match: StateMatch): string {
    switch (match.kind) {
        case 'equals':
            return `is ${valueText(match.value)}`
        case 'above':
            return `is above ${match.threshold}`
        case 'below':
            return `is below ${match.threshold}`
    }
}

export function triggerText(trigger: Trigger): string {
    switch (trigger.kind) {
        case 'time':
            return trigger.weekdays.length === 7
                ? `At ${trigger.time} every day`
                : `At ${trigger.time} on ${weekdaysText(trigger.weekdays)}`
        case 'oneOff':
            return `Once on ${trigger.date} at ${trigger.time}`
        case 'sun': {
            const text = sunText(trigger.event, trigger.offsetMinutes)
            return trigger.offsetMinutes === 0 ? `At ${text}` : capital(text)
        }
        case 'state': {
            const hold =
                trigger.holdMinutes === null
                    ? ''
                    : ` for ${trigger.holdMinutes} min`
            const verb =
                trigger.holdMinutes === null
                    ? matchText(trigger.match)
                    : holdsText(trigger.match)
            return `When ${trigger.deviceName} ${trigger.field} ${verb}${hold}`
        }
    }
}

/** The list's trigger line: the first trigger, and how many more. */
export function triggersSummary(first: Trigger, kinds: TriggerKind[]): string {
    const more = kinds.length - 1
    return more > 0
        ? `${triggerText(first)}, and ${more} more`
        : triggerText(first)
}

function timePointText(point: TimePoint): string {
    return point.kind === 'time'
        ? point.time
        : sunText(point.event, point.offsetMinutes)
}

export function conditionText(condition: Condition): string {
    switch (condition.kind) {
        case 'timeWindow':
            return `Between ${timePointText(condition.start)} and ${timePointText(condition.end)}`
        case 'weekdays':
            return `On ${weekdaysText(condition.weekdays)}`
        case 'state':
            return `${condition.deviceName} ${condition.field} ${holdsText(condition.match)}`
    }
}

export function actionText(action: Action): string {
    const values = Object.entries(action.payload)
        .map(([field, value]) => `${field} to ${String(value)}`)
        .join(', ')
    return `Set ${action.deviceName} ${values}`
}

function capital(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1)
}

const SKIP_REASONS: Record<SkipReason, string> = {
    conditionNotMet: 'a condition was not met',
    conditionUnavailable: "a condition's Device was unavailable",
    missed: 'it was due more than 15 minutes before the Controller could run it',
    chainDepthCap: 'it was started by too long a chain of Automations',
    rateCap: 'it ran more than 10 times in a minute',
    deviceRemoved: 'a Device it uses was removed',
    homeLocationMissing: 'the Home location is not set',
}

export function skipReasonText(reason: SkipReason): string {
    return SKIP_REASONS[reason]
}

/** "Ran on time, succeeded", "Ran late, partly failed", "Skipped: …". */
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

export function startedByText(startedBy: RunStartedBy): string {
    if (startedBy.kind === 'runNow') {
        return `Run now by ${accountText(startedBy.by)}`
    }
    const kinds: Record<TriggerKind, string> = {
        time: 'Time trigger',
        oneOff: 'One-off trigger',
        sun: 'Sun trigger',
        state: 'State trigger',
    }
    return kinds[startedBy.triggerKind]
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
    if (needs.reason === 'homeLocationMissing') {
        return 'Needs attention: the Home location was cleared, so sunrise and sunset are unknown. Set it in Home settings, then edit this Automation.'
    }
    const names = needs.devices.map(({ deviceName }) => deviceName)
    const listed =
        names.length === 1
            ? `${names[0]} was`
            : `${names.slice(0, -1).join(', ')} and ${names.at(-1)} were`
    return `Needs attention: ${listed} removed. Edit it to fix.`
}

/** An instant as a date and time in the Home timezone (UTC until one is set). */
export function instantText(instant: string, timezone: string | null): string {
    const text = new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: timezone ?? 'UTC',
    }).format(new Date(instant))
    return timezone ? text : `${text} UTC`
}
