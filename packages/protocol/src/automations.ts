import { z } from 'zod'

export const AUTOMATION_LIMITS = {
    automations: 200,
    triggers: 10,
    conditions: 10,
    actions: 25,
} as const

export const AUTOMATION_RUNS_PAGE_LIMIT = 10

export const AUTOMATION_ERROR_CODES = {
    notFound: 'automation_not_found',
    tooManyAutomations: 'too_many_automations',
    tooManyTriggers: 'too_many_triggers',
    tooManyConditions: 'too_many_conditions',
    tooManyActions: 'too_many_actions',
    invalid: 'automation_invalid',
    homeTimezoneRequired: 'home_timezone_required',
    homeLocationRequired: 'home_location_required',
    oneOffPassed: 'one_off_passed',
    deviceNotFound: 'device_not_found',
    fieldNotObservable: 'field_not_observable',
    fieldNotNumeric: 'field_not_numeric',
    fieldNotSettable: 'field_not_settable',
    valueNotAllowed: 'value_not_allowed',
    invalidCursor: 'invalid_cursor',
    invalidTimezone: 'invalid_timezone',
    invalidLocation: 'invalid_location',
    ownerRequired: 'owner_required',
} as const

const instantSchema = z.string().datetime({ offset: true })

export const localTimeSchema = z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM, 24-hour')

export const localDateSchema = z.iso.date()

export const weekdaySchema = z.enum([
    'mon',
    'tue',
    'wed',
    'thu',
    'fri',
    'sat',
    'sun',
])
export type Weekday = z.infer<typeof weekdaySchema>

const weekdaysSchema = z
    .array(weekdaySchema)
    .min(1)
    .max(7)
    .refine((days) => new Set(days).size === days.length, 'Repeated weekday')

export const sunEventSchema = z.enum(['sunrise', 'sunset'])
export type SunEvent = z.infer<typeof sunEventSchema>

const offsetMinutesSchema = z.number().int().min(-180).max(180)

const fieldSchema = z.string().min(1).max(64)

export const stateValueSchema = z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
])
export type StateValue = z.infer<typeof stateValueSchema>

export const stateMatchSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('equals'), value: stateValueSchema }),
    z.object({ kind: z.literal('above'), threshold: z.number().finite() }),
    z.object({ kind: z.literal('below'), threshold: z.number().finite() }),
])
export type StateMatch = z.infer<typeof stateMatchSchema>

export const accountRefSchema = z.object({
    accountId: z.string(),
    name: z.string().nullable(),
})
export type AccountRef = z.infer<typeof accountRefSchema>

export const triggerKindSchema = z.enum(['time', 'oneOff', 'sun', 'state'])
export type TriggerKind = z.infer<typeof triggerKindSchema>

const timeTriggerFields = {
    kind: z.literal('time'),
    time: localTimeSchema,
    weekdays: weekdaysSchema,
}
const oneOffTriggerFields = {
    kind: z.literal('oneOff'),
    date: localDateSchema,
    time: localTimeSchema,
}
const sunTriggerFields = {
    kind: z.literal('sun'),
    event: sunEventSchema,
    offsetMinutes: offsetMinutesSchema,
}
const stateTriggerFields = {
    kind: z.literal('state'),
    deviceId: z.string().uuid(),
    field: fieldSchema,
    match: stateMatchSchema,
}
const holdMinutesSchema = z.number().int().min(1).max(1440)

export const triggerInputSchema = z.discriminatedUnion('kind', [
    z.object({ id: z.string().uuid().optional(), ...timeTriggerFields }),
    z.object({ id: z.string().uuid().optional(), ...oneOffTriggerFields }),
    z.object({ id: z.string().uuid().optional(), ...sunTriggerFields }),
    z.object({
        id: z.string().uuid().optional(),
        ...stateTriggerFields,
        holdMinutes: holdMinutesSchema.nullish(),
    }),
])
export type TriggerInput = z.infer<typeof triggerInputSchema>

export const triggerSchema = z.discriminatedUnion('kind', [
    z.object({ id: z.string().uuid(), ...timeTriggerFields }),
    z.object({ id: z.string().uuid(), ...oneOffTriggerFields }),
    z.object({ id: z.string().uuid(), ...sunTriggerFields }),
    z.object({
        id: z.string().uuid(),
        ...stateTriggerFields,
        deviceName: z.string(),
        holdMinutes: holdMinutesSchema.nullable(),
    }),
])
export type Trigger = z.infer<typeof triggerSchema>

export const timePointSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('time'), time: localTimeSchema }),
    z.object({
        kind: z.literal('sun'),
        event: sunEventSchema,
        offsetMinutes: offsetMinutesSchema,
    }),
])
export type TimePoint = z.infer<typeof timePointSchema>

function sameFixedTime(start: TimePoint, end: TimePoint): boolean {
    return (
        start.kind === 'time' && end.kind === 'time' && start.time === end.time
    )
}

const timeWindowConditionSchema = z
    .object({
        kind: z.literal('timeWindow'),
        start: timePointSchema,
        end: timePointSchema,
    })
    .refine(({ start, end }) => !sameFixedTime(start, end), {
        message: 'A time window needs two different times',
    })
const weekdaysConditionSchema = z.object({
    kind: z.literal('weekdays'),
    weekdays: weekdaysSchema,
})
const stateConditionFields = {
    kind: z.literal('state'),
    deviceId: z.string().uuid(),
    field: fieldSchema,
    match: stateMatchSchema,
}

export const conditionInputSchema = z.discriminatedUnion('kind', [
    timeWindowConditionSchema,
    weekdaysConditionSchema,
    z.object(stateConditionFields),
])
export type ConditionInput = z.infer<typeof conditionInputSchema>

export const conditionSchema = z.discriminatedUnion('kind', [
    timeWindowConditionSchema,
    weekdaysConditionSchema,
    z.object({ ...stateConditionFields, deviceName: z.string() }),
])
export type Condition = z.infer<typeof conditionSchema>

function hasToggle(value: unknown): boolean {
    if (typeof value === 'string') return value.toUpperCase() === 'TOGGLE'
    if (Array.isArray(value)) return value.some(hasToggle)
    if (typeof value === 'object' && value !== null) {
        return Object.values(value).some(hasToggle)
    }
    return false
}

const actionPayloadSchema = z
    .record(z.string().min(1), z.unknown())
    .refine((payload) => {
        const keys = Object.keys(payload).length
        return keys >= 1 && keys <= 32
    }, 'An action sets 1 to 32 values')
    .refine((payload) => !hasToggle(payload), 'Actions set absolute values')

const actionFields = {
    deviceId: z.string().uuid(),
    payload: actionPayloadSchema,
}

export const actionInputSchema = z.object(actionFields)
export type ActionInput = z.infer<typeof actionInputSchema>

export const actionSchema = z.object({
    ...actionFields,
    deviceName: z.string(),
})
export type Action = z.infer<typeof actionSchema>

const automationNameSchema = z.string().trim().min(1).max(100)

function uniqueTriggerIds(triggers: { id?: string | undefined }[]): boolean {
    const ids = triggers.flatMap(({ id }) => (id ? [id] : []))
    return new Set(ids).size === ids.length
}

export const automationInputSchema = z.object({
    name: automationNameSchema,
    enabled: z.boolean(),
    triggers: z
        .array(triggerInputSchema)
        .min(1)
        .max(AUTOMATION_LIMITS.triggers)
        .refine(uniqueTriggerIds, 'Repeated trigger id'),
    conditions: z.array(conditionInputSchema).max(AUTOMATION_LIMITS.conditions),
    actions: z.array(actionInputSchema).min(1).max(AUTOMATION_LIMITS.actions),
})
export type AutomationInput = z.infer<typeof automationInputSchema>

export const needsAttentionSchema = z.discriminatedUnion('reason', [
    z.object({
        reason: z.literal('deviceRemoved'),
        devices: z
            .array(
                z.object({
                    deviceId: z.string().uuid(),
                    deviceName: z.string(),
                })
            )
            .min(1),
    }),
    z.object({ reason: z.literal('homeLocationMissing') }),
])
export type NeedsAttention = z.infer<typeof needsAttentionSchema>

export const automationSchema = z.object({
    id: z.string().uuid(),
    name: z.string(),
    enabled: z.boolean(),
    needsAttention: needsAttentionSchema.nullable(),
    createdBy: accountRefSchema.nullable(),
    lastEditedBy: accountRefSchema.nullable(),
    createdAt: instantSchema,
    updatedAt: instantSchema,
    triggers: z.array(triggerSchema),
    conditions: z.array(conditionSchema),
    actions: z.array(actionSchema),
})
export type Automation = z.infer<typeof automationSchema>

export const commandOutcomeSchema = z.enum([
    'pending_dispatch',
    'accepted',
    'confirmed',
    'rejected',
    'failed',
    'unconfirmed',
])
export type CommandOutcome = z.infer<typeof commandOutcomeSchema>

export const runStartedBySchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('trigger'),
        triggerId: z.string().uuid(),
        triggerKind: triggerKindSchema,
    }),
    z.object({
        kind: z.literal('runNow'),
        membershipId: z.string(),
        by: accountRefSchema.nullable(),
    }),
])
export type RunStartedBy = z.infer<typeof runStartedBySchema>

export const skipReasonSchema = z.enum([
    'conditionNotMet',
    'conditionUnavailable',
    'missed',
    'chainDepthCap',
    'rateCap',
    'deviceRemoved',
    'homeLocationMissing',
])
export type SkipReason = z.infer<typeof skipReasonSchema>

export const runResultSchema = z.enum(['onTime', 'late', 'skipped'])
export type RunResult = z.infer<typeof runResultSchema>

export const runOutcomeSchema = z.enum([
    'pending',
    'succeeded',
    'partlyFailed',
    'failed',
])
export type RunOutcome = z.infer<typeof runOutcomeSchema>

export const runActionSchema = z.object({
    position: z.number().int().min(0),
    deviceId: z.string().uuid(),
    deviceName: z.string(),
    commandId: z.string(),
    outcome: commandOutcomeSchema,
    errorCode: z.string().nullable(),
})
export type RunAction = z.infer<typeof runActionSchema>

const runSummaryFields = {
    id: z.string().uuid(),
    dueAt: instantSchema,
    ranAt: instantSchema.nullable(),
    result: runResultSchema,
    skipReason: skipReasonSchema.nullable(),
    outcome: runOutcomeSchema.nullable(),
}

export const automationRunSummarySchema = z.object(runSummaryFields)
export type AutomationRunSummary = z.infer<typeof automationRunSummarySchema>

export const automationRunSchema = z.object({
    ...runSummaryFields,
    automationId: z.string().uuid(),
    startedBy: runStartedBySchema,
    chainDepth: z.number().int().min(0),
    actions: z.array(runActionSchema),
    finishedAt: instantSchema.nullable(),
})
export type AutomationRun = z.infer<typeof automationRunSchema>

export type AutomationRunsPage = {
    runs: AutomationRun[]
    nextCursor: string | null
}

export const automationSummarySchema = z.object({
    id: z.string().uuid(),
    name: z.string(),
    enabled: z.boolean(),
    needsAttention: needsAttentionSchema.nullable(),
    triggerKinds: z.array(triggerKindSchema),
    firstTrigger: triggerSchema,
    conditionCount: z.number().int().min(0),
    actionCount: z.number().int().min(0),
    lastRun: automationRunSummarySchema.nullable(),
    updatedAt: instantSchema,
})
export type AutomationSummary = z.infer<typeof automationSummarySchema>

export const attentionItemSchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('runFailed'),
        automationId: z.string().uuid(),
        automationName: z.string(),
        runId: z.string().uuid(),
        at: instantSchema,
        outcome: z.enum(['failed', 'partlyFailed']),
    }),
    z.object({
        kind: z.literal('runSkipped'),
        automationId: z.string().uuid(),
        automationName: z.string(),
        runId: z.string().uuid(),
        at: instantSchema,
        skipReason: skipReasonSchema,
    }),
    z.object({
        kind: z.literal('needsAttention'),
        automationId: z.string().uuid(),
        automationName: z.string(),
        needsAttention: needsAttentionSchema,
    }),
    z.object({
        kind: z.literal('schedulesPaused'),
        since: instantSchema.nullable(),
    }),
])
export type AttentionItem = z.infer<typeof attentionItemSchema>

export const automationAttentionSchema = z.object({
    items: z.array(attentionItemSchema),
    timezone: z.string().nullable(),
})
export type AutomationAttention = z.infer<typeof automationAttentionSchema>

export const homeTimezoneSchema = z.object({
    timezone: z.string().nullable(),
    next: z
        .object({ timezone: z.string(), effectiveFrom: instantSchema })
        .nullable(),
})
export type HomeTimezone = z.infer<typeof homeTimezoneSchema>

export const homeLocationSchema = z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
})
export type HomeLocation = z.infer<typeof homeLocationSchema>

export function roundCoordinate(value: number): number {
    return (Math.sign(value) * Math.round(Math.abs(value) * 100)) / 100
}

export const stateFieldValueSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('boolean') }),
    z.object({ kind: z.literal('enum'), values: z.array(z.string()) }),
    z.object({
        kind: z.literal('numeric'),
        range: z.object({ min: z.number(), max: z.number() }).optional(),
        unit: z.string().optional(),
    }),
])
export type StateFieldValue = z.infer<typeof stateFieldValueSchema>

export const stateFieldSchema = z.object({
    name: z.string(),
    observable: z.boolean(),
    settable: z.boolean(),
    value: stateFieldValueSchema,
})
export type StateField = z.infer<typeof stateFieldSchema>

export const deviceStateFieldsSchema = z.object({
    deviceId: z.string().uuid(),
    fields: z.array(stateFieldSchema),
})
export type DeviceStateFields = z.infer<typeof deviceStateFieldsSchema>

const automationIdField = { automationId: z.string().uuid() }

export const automationRequestSchemas = [
    z.object({ type: z.literal('listDeviceStateFields') }),
    z.object({ type: z.literal('listAutomations') }),
    z.object({ type: z.literal('getAutomation'), ...automationIdField }),
    z.object({
        type: z.literal('createAutomation'),
        automation: automationInputSchema,
    }),
    z.object({
        type: z.literal('updateAutomation'),
        ...automationIdField,
        automation: automationInputSchema,
    }),
    z.object({ type: z.literal('deleteAutomation'), ...automationIdField }),
    z.object({
        type: z.literal('setAutomationEnabled'),
        ...automationIdField,
        enabled: z.boolean(),
    }),
    z.object({ type: z.literal('runAutomationNow'), ...automationIdField }),
    z.object({
        type: z.literal('listAutomationRuns'),
        ...automationIdField,
        cursor: z.string().min(1).max(256).optional(),
        limit: z
            .number()
            .int()
            .min(1)
            .max(AUTOMATION_RUNS_PAGE_LIMIT)
            .optional(),
    }),
    z.object({ type: z.literal('getAutomationAttention') }),
    z.object({ type: z.literal('getHomeTimezone') }),
    z.object({
        type: z.literal('setHomeTimezone'),
        timezone: z.string().min(1).max(64),
    }),
    z.object({ type: z.literal('getHomeLocation') }),
    homeLocationSchema.extend({ type: z.literal('setHomeLocation') }),
    z.object({ type: z.literal('clearHomeLocation') }),
] as const

export const AUTOMATION_READ_REQUESTS = [
    'listDeviceStateFields',
    'listAutomations',
    'getAutomation',
    'listAutomationRuns',
    'getAutomationAttention',
    'getHomeTimezone',
    'getHomeLocation',
] as const

export const automationReplySchemas = [
    z.object({
        type: z.literal('deviceStateFields'),
        devices: z.array(deviceStateFieldsSchema),
    }),
    z.object({
        type: z.literal('automations'),
        automations: z.array(automationSummarySchema),
    }),
    z.object({ type: z.literal('automation'), automation: automationSchema }),
    z.object({ type: z.literal('automationDeleted'), ...automationIdField }),
    z.object({ type: z.literal('automationRun'), run: automationRunSchema }),
    z.object({
        type: z.literal('automationRuns'),
        ...automationIdField,
        runs: z.array(automationRunSchema),
        nextCursor: z.string().nullable(),
    }),
    automationAttentionSchema.extend({
        type: z.literal('automationAttention'),
    }),
    homeTimezoneSchema.extend({ type: z.literal('homeTimezone') }),
    z.object({
        type: z.literal('homeLocation'),
        location: homeLocationSchema.nullable(),
    }),
] as const

export const automationChangedEventSchema = z.object({
    type: z.literal('automationChanged'),
    ...automationIdField,
    change: z.enum(['created', 'updated', 'deleted']),
})
export const automationRunFinishedEventSchema = z.object({
    type: z.literal('automationRunFinished'),
    ...automationIdField,
    runId: z.string().uuid(),
})
export const automationAttentionChangedEventSchema = z.object({
    type: z.literal('automationAttentionChanged'),
})

export const homeTimezoneChangedEventSchema = z.object({
    type: z.literal('homeTimezoneChanged'),
})
export const homeLocationChangedEventSchema = z.object({
    type: z.literal('homeLocationChanged'),
})

export const homeEventsMissedEventSchema = z.object({
    type: z.literal('homeEventsMissed'),
})

export const automationPushSchemas = [
    automationChangedEventSchema,
    automationRunFinishedEventSchema,
    automationAttentionChangedEventSchema,
    homeTimezoneChangedEventSchema,
    homeLocationChangedEventSchema,
    homeEventsMissedEventSchema,
] as const
