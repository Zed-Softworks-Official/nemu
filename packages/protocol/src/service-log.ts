import { z } from 'zod'

import { instantSchema } from './system-status.ts'

export const loggedServiceSchema = z.enum([
    'core',
    'postgresql',
    'mqttBroker',
    'valkey',
    'zigbee',
    'matter',
    'updater',
    'logReader',
    'archiver',
])
export type LoggedService = z.infer<typeof loggedServiceSchema>

export const serviceLogRequestSchema = z.object({
    service: loggedServiceSchema,
    since: instantSchema.optional(),
})
export type ServiceLogRequest = z.infer<typeof serviceLogRequestSchema>

export const serviceLogSnapshotSchema = z.object({
    lines: z.array(z.string()),
    truncated: z.boolean(),
})
export type ServiceLogSnapshot = z.infer<typeof serviceLogSnapshotSchema>

export const serviceLogErrorCode = {
    ownerRequired: 'owner_required',
    logReaderUnavailable: 'log_reader_unavailable',
    serviceLogUnreadable: 'service_log_unreadable',
    noServiceLog: 'no_service_log',
    tailNeedsLan: 'tail_needs_lan',
    tailLimitReached: 'tail_limit_reached',
} as const

export const tailServiceLogMessageSchema = serviceLogRequestSchema.extend({
    type: z.literal('tailServiceLog'),
    requestId: z.string(),
})

export const endServiceLogTailMessageSchema = z.object({
    type: z.literal('endServiceLogTail'),
    requestId: z.string(),
})

export const serviceLogTailEndReasonSchema = z.enum([
    'closed',
    'idle',
    'lanLost',
])
export type ServiceLogTailEndReason = z.infer<
    typeof serviceLogTailEndReasonSchema
>

export const serviceLogTailEventSchema = z.discriminatedUnion('type', [
    serviceLogSnapshotSchema.extend({
        type: z.literal('serviceLogTailStarted'),
        requestId: z.string(),
    }),
    z.object({
        type: z.literal('serviceLogLine'),
        requestId: z.string(),
        line: z.string(),
    }),
    z.object({
        type: z.literal('serviceLogTailEnded'),
        requestId: z.string(),
        reason: serviceLogTailEndReasonSchema.exclude(['lanLost']),
    }),
])
export type ServiceLogTailEvent = z.infer<typeof serviceLogTailEventSchema>

const serviceLogTailStartedSchema = serviceLogTailEventSchema.options[0]
const serviceLogLineSchema = serviceLogTailEventSchema.options[1]
const serviceLogTailEndedSchema = serviceLogTailEventSchema.options[2]

export const serviceLogTailRequestSchemas = [
    serviceLogRequestSchema.extend({ type: z.literal('tailServiceLog') }),
    endServiceLogTailMessageSchema,
] as const

export const serviceLogTailReplySchemas = [
    serviceLogTailStartedSchema,
    serviceLogTailEndedSchema,
] as const

export const serviceLogTailPushSchemas = [
    serviceLogLineSchema,
    serviceLogTailEndedSchema,
] as const
