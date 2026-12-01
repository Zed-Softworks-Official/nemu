import { z } from 'zod'

import { instantSchema } from './system-status.ts'

// A Service log, read through the Controller's Log reader (ADR-0042). Only
// Owners can read one. LAN `GET /api/system/logs/{service}?since=` and Relay
// `getServiceLog` return the same snapshot. Every line is already redacted.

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
} as const
