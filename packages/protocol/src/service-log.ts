import { z } from 'zod'

import { instantSchema } from './system-status.ts'

// A Service log, read through the Controller's Log reader (ADR-0042). Only
// Owners can read one. LAN `GET /api/system/logs/{service}?since=` and Relay
// `getServiceLog` return the same snapshot. Every line is already redacted.
// A tail runs only on the LAN WebSocket: Relay refuses it.

/** The Controller services that run as processes, so have a Service log. */
export const loggedServiceSchema = z.enum([
    'core',
    'postgresql',
    'mqttBroker',
    'zigbee',
    'matter',
    'updater',
    'logReader',
])
export type LoggedService = z.infer<typeof loggedServiceSchema>

/** Which Service log to read, and from when. */
export const serviceLogRequestSchema = z.object({
    service: loggedServiceSchema,
    since: instantSchema.optional(),
})
export type ServiceLogRequest = z.infer<typeof serviceLogRequestSchema>

/**
 * The most recent lines, oldest first. `truncated` is set when a size cap
 * left out older lines.
 */
export const serviceLogSnapshotSchema = z.object({
    lines: z.array(z.string()),
    truncated: z.boolean(),
})
export type ServiceLogSnapshot = z.infer<typeof serviceLogSnapshotSchema>

/** The `error.code` values a Service log request is refused with. */
export const serviceLogErrorCode = {
    /** A Member asked: only Owners read Service logs. */
    ownerRequired: 'owner_required',
    /** The Log reader isn't answering, whatever the service's own status. */
    logReaderUnavailable: 'log_reader_unavailable',
    /** The Log reader answered but couldn't read this service's log. */
    serviceLogUnreadable: 'service_log_unreadable',
    /** The service isn't a process: the Relay link, the Convex link, Wi-Fi. */
    noServiceLog: 'no_service_log',
    /** A tail asked over Relay: it runs only on the Home network. */
    tailNeedsLan: 'tail_needs_lan',
    /** The Controller already runs its four tails. */
    tailLimitReached: 'tail_limit_reached',
} as const

/** Starts a tail on the LAN WebSocket. */
export const tailServiceLogMessageSchema = serviceLogRequestSchema.extend({
    type: z.literal('tailServiceLog'),
    requestId: z.string(),
})

/** Ends the client's tail. */
export const endServiceLogTailMessageSchema = z.object({
    type: z.literal('endServiceLogTail'),
    requestId: z.string(),
})

/**
 * Why a tail ended: the client closed it or its log ended (`closed`), its
 * client sent nothing for 30 minutes (`idle`), or the client lost the LAN
 * WebSocket (`lanLost`, which only the client reports).
 */
export const serviceLogTailEndReasonSchema = z.enum([
    'closed',
    'idle',
    'lanLost',
])
export type ServiceLogTailEndReason = z.infer<
    typeof serviceLogTailEndReasonSchema
>

/**
 * What Core sends about a tail on the LAN WebSocket: its snapshot, each
 * appended line, and its end. A refused tail gets a `commandResult` error.
 */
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

/**
 * A tail as Controller requests (ADR-0044), on a Local link only. The
 * sealed request's requestId names the tail; `endServiceLogTail` names it
 * to end it.
 */
export const serviceLogTailRequestSchemas = [
    serviceLogRequestSchema.extend({ type: z.literal('tailServiceLog') }),
    endServiceLogTailMessageSchema,
] as const

/** A tail's snapshot answers its request; ending it answers with the end. */
export const serviceLogTailReplySchemas = [
    serviceLogTailStartedSchema,
    serviceLogTailEndedSchema,
] as const

/** Each appended line, and the end of a log, are pushes down the link. */
export const serviceLogTailPushSchemas = [
    serviceLogLineSchema,
    serviceLogTailEndedSchema,
] as const
