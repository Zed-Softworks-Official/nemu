/**
 * The Automation editor's checks, shared by the dashboard and the mobile
 * app: the same checks the Controller makes, so the editor explains a
 * problem before saving instead of after, and words for a refusal when the
 * Controller still says no. Fields are named in words (`fieldLabel`).
 *
 * A number someone is still typing may be `NaN`; the checks say so.
 */
import {
    type ActionInput,
    ApiError,
    AUTOMATION_ERROR_CODES,
    AUTOMATION_LIMITS,
    type AutomationInput,
    automationInputSchema,
    type ConditionInput,
    type DeviceStateFields,
    type StateField,
    type StateMatch,
    type TimePoint,
    type TriggerInput,
} from '@nemu/protocol'
import { type DeviceNames, fieldLabel } from './automation-text.ts'

export const SUN_OFFSET_LIMIT = 180
export const HOLD_LIMIT = 1440
export const NAME_LIMIT = 100

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

/** What the Home offers an Automation. */
export type AutomationContext = {
    timezone: string | null
    hasLocation: boolean
    /** Each Device's state fields, by Device id. */
    fields: ReadonlyMap<string, StateField[]>
    deviceName: DeviceNames
}

export function fieldsByDevice(
    devices: readonly DeviceStateFields[]
): Map<string, StateField[]> {
    return new Map(devices.map((device) => [device.deviceId, device.fields]))
}

/** Fields a State trigger or condition can watch. */
export function observableFields(
    context: Pick<AutomationContext, 'fields'>,
    deviceId: string
): StateField[] {
    return (context.fields.get(deviceId) ?? []).filter((f) => f.observable)
}

/** Fields an action can set. */
export function settableFields(
    context: Pick<AutomationContext, 'fields'>,
    deviceId: string
): StateField[] {
    return (context.fields.get(deviceId) ?? []).filter((f) => f.settable)
}

/** An outlet of a strip; an action that sets one sets nothing else (NEM-426). */
export function isOutletField(name: string): boolean {
    return name.startsWith('outlet_')
}

/** Whether anything runs on the Home clock, which needs the Home timezone. */
export function usesClock(input: AutomationInput): boolean {
    return (
        input.triggers.some((t) => t.kind !== 'state') ||
        input.conditions.some((c) => c.kind !== 'state')
    )
}

function usesSun(input: AutomationInput): boolean {
    return (
        input.triggers.some((t) => t.kind === 'sun') ||
        input.conditions.some(
            (c) =>
                c.kind === 'timeWindow' &&
                (c.start.kind === 'sun' || c.end.kind === 'sun')
        )
    )
}

function wholeIn(value: number | null, min: number, max: number): boolean {
    return (
        value !== null &&
        Number.isInteger(value) &&
        value >= min &&
        value <= max
    )
}

function isNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Why `value` can't be `field`'s, or null when it can. `anyNumber` lets a
 * watched value fall outside the range a Device accepts in a Command.
 */
function valueProblem(
    field: StateField,
    value: unknown,
    anyNumber = false
): string | null {
    const label = fieldLabel(field.name)
    switch (field.value.kind) {
        case 'boolean':
            return typeof value === 'boolean'
                ? null
                : `choose a value for ${label}.`
        case 'enum':
            return typeof value === 'string' &&
                field.value.values.includes(value)
                ? null
                : `choose a value for ${label}.`
        case 'numeric': {
            if (!isNumber(value)) return `enter a number for ${label}.`
            const range = field.value.range
            if (anyNumber || !range) return null
            return value >= range.min && value <= range.max
                ? null
                : `${label} must be from ${range.min} to ${range.max}.`
        }
    }
}

function timeProblem(time: string): string | null {
    return TIME.test(time) ? null : 'enter a time.'
}

function offsetProblem(offset: number): string | null {
    return wholeIn(offset, -SUN_OFFSET_LIMIT, SUN_OFFSET_LIMIT)
        ? null
        : `the offset is whole minutes from -${SUN_OFFSET_LIMIT} to ${SUN_OFFSET_LIMIT}.`
}

function pointProblem(point: TimePoint): string | null {
    return point.kind === 'time'
        ? timeProblem(point.time)
        : offsetProblem(point.offsetMinutes)
}

function stateProblems(
    part: { deviceId: string; field: string; match: StateMatch },
    context: AutomationContext
): string[] {
    if (!part.deviceId) return ['choose a Device.']
    const field = observableFields(context, part.deviceId).find(
        (f) => f.name === part.field
    )
    if (!field) return ['choose a field to watch.']
    if (part.match.kind === 'equals') {
        const problem = valueProblem(field, part.match.value, true)
        return problem ? [problem] : []
    }
    const label = fieldLabel(field.name)
    if (field.value.kind !== 'numeric') return [`${label} is not a number.`]
    return isNumber(part.match.threshold)
        ? []
        : [`enter a number for ${label}.`]
}

function triggerProblems(
    trigger: TriggerInput,
    context: AutomationContext
): (string | null)[] {
    switch (trigger.kind) {
        case 'time':
            return [
                timeProblem(trigger.time),
                trigger.weekdays.length === 0
                    ? 'choose at least one weekday.'
                    : null,
            ]
        case 'oneOff':
            return [
                DATE.test(trigger.date) &&
                !Number.isNaN(Date.parse(trigger.date))
                    ? null
                    : 'enter a date.',
                timeProblem(trigger.time),
            ]
        case 'sun':
            return [offsetProblem(trigger.offsetMinutes)]
        case 'state':
            return [
                ...stateProblems(trigger, context),
                trigger.holdMinutes == null ||
                wholeIn(trigger.holdMinutes, 1, HOLD_LIMIT)
                    ? null
                    : `the hold is whole minutes from 1 to ${HOLD_LIMIT}.`,
            ]
    }
}

function conditionProblems(
    condition: ConditionInput,
    context: AutomationContext
): (string | null)[] {
    switch (condition.kind) {
        case 'timeWindow': {
            const same =
                condition.start.kind === 'time' &&
                condition.end.kind === 'time' &&
                condition.start.time === condition.end.time
            const point =
                pointProblem(condition.start) ?? pointProblem(condition.end)
            return [
                point,
                !point && same
                    ? 'a time window needs two different times.'
                    : null,
            ]
        }
        case 'weekdays':
            return [
                condition.weekdays.length === 0
                    ? 'choose at least one weekday.'
                    : null,
            ]
        case 'state':
            return stateProblems(condition, context)
    }
}

function actionProblems(
    action: ActionInput,
    context: AutomationContext
): string[] {
    if (!action.deviceId) return ['choose a Device.']
    const settable = settableFields(context, action.deviceId)
    if (settable.length === 0) {
        return [`${context.deviceName(action.deviceId)} can't be set.`]
    }
    const entries = Object.entries(action.payload)
    if (entries.length === 0) return ['choose something to set.']
    if (entries.length > 1 && entries.some(([name]) => isOutletField(name))) {
        return [
            'an action that sets an outlet sets only that outlet. Add another action for the rest.',
        ]
    }
    return entries.flatMap(([name, value]) => {
        const field = settable.find((f) => f.name === name)
        if (!field) return [`${fieldLabel(name)} can't be set on this Device.`]
        const problem = valueProblem(field, value)
        return problem ? [problem] : []
    })
}

function countProblem(
    count: number,
    limit: number,
    noun: string
): string | null {
    return count > limit
        ? `An Automation can have at most ${limit} ${noun}.`
        : null
}

/**
 * Everything that would stop the Controller saving `input`, in words, each
 * part's problems led by its place ("Trigger 2: …"). Empty means it can be
 * sent.
 */
export function automationProblems(
    input: AutomationInput,
    context: AutomationContext
): string[] {
    const found: (string | null)[] = []
    const name = input.name.trim()
    if (name === '') found.push('Give it a name.')
    else if (name.length > NAME_LIMIT) {
        found.push(`Names are at most ${NAME_LIMIT} characters.`)
    }
    const each = <T>(
        parts: readonly T[],
        label: string,
        problems: (part: T) => (string | null)[]
    ) => {
        parts.forEach((part, index) => {
            for (const problem of problems(part)) {
                if (problem) found.push(`${label} ${index + 1}: ${problem}`)
            }
        })
    }

    if (input.triggers.length === 0) found.push('Add at least one trigger.')
    found.push(
        countProblem(
            input.triggers.length,
            AUTOMATION_LIMITS.triggers,
            'triggers'
        )
    )
    each(input.triggers, 'Trigger', (t) => triggerProblems(t, context))
    found.push(
        countProblem(
            input.conditions.length,
            AUTOMATION_LIMITS.conditions,
            'conditions'
        )
    )
    each(input.conditions, 'Condition', (c) => conditionProblems(c, context))
    if (input.actions.length === 0) found.push('Add at least one action.')
    found.push(
        countProblem(input.actions.length, AUTOMATION_LIMITS.actions, 'actions')
    )
    each(input.actions, 'Action', (a) => actionProblems(a, context))
    if (usesClock(input) && context.timezone === null) {
        found.push(
            'Set the Home timezone before saving a time, one-off or sun trigger, or a time window or weekday condition.'
        )
    }
    if (usesSun(input) && !context.hasLocation) {
        found.push(
            'Set the Home location in Home settings to use sunrise and sunset.'
        )
    }
    const problems = found.filter((problem) => problem !== null)
    if (
        problems.length === 0 &&
        !automationInputSchema.safeParse({ ...input, name }).success
    ) {
        problems.push('Something in this Automation isn’t valid.')
    }
    return problems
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

/** Whether a Home with `count` Automations can't have another (story 10). */
export function atAutomationLimit(count: number): boolean {
    return count >= AUTOMATION_LIMITS.automations
}

/** What a Home at its Automation limit tells the person. */
export const AUTOMATION_LIMIT_TEXT = `This Home has ${AUTOMATION_LIMITS.automations} Automations, the most it can have. Delete one to add another.`

/** Why the Controller refused to save an Automation, in words. */
export function refusalText(
    error: unknown,
    context: Pick<AutomationContext, 'deviceName'>
): string {
    if (!(error instanceof ApiError)) {
        return error instanceof Error ? error.message : String(error)
    }
    const codes = AUTOMATION_ERROR_CODES
    const at = detailsField(error)
    const device = at ? context.deviceName(at.deviceId) : 'A Device'
    const field = at ? fieldLabel(at.field).toLowerCase() : 'that field'
    switch (error.code) {
        case codes.tooManyAutomations:
            return AUTOMATION_LIMIT_TEXT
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
        case codes.oneOffPassed:
            return 'Its one-off time has passed. Pick a later time to turn it on.'
        case codes.deviceNotFound:
            return 'A Device it uses is no longer in this Home. Choose another.'
        case codes.fieldNotObservable:
            return `${device} doesn't report ${field}.`
        case codes.fieldNotNumeric:
            return `${device} ${field} is not a number, so it has no above or below.`
        case codes.fieldNotSettable:
            return `${device} can't set ${field}.`
        case codes.valueNotAllowed:
            return `${device} doesn't accept that value for ${field}.`
        case codes.notFound:
            return 'This Automation was deleted.'
        default:
            return error.message
    }
}
