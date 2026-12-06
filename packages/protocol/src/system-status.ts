import { z } from 'zod'

import { releaseChannelSchema } from './api.ts'

// The Controller's own health, the same for every Membership (amended
// ADR-0006). `getSystemStatus`, on a Local link or over the Relay, returns
// it. Levels come from the Controller; clients only colour them.

const unitSchema = z.enum(['percent', 'celsius', 'bytes', 'seconds'])
const measuredLevelSchema = z.enum(['ok', 'warning', 'critical'])

/** An instant Core sends, as ISO 8601 with its offset. */
export const instantSchema = z.iso.datetime({ offset: true })

/** A measured value with its level, or unavailable: never 0 for a missing sensor. */
export const readingSchema = z.union([
    z.object({
        value: z.number(),
        unit: unitSchema,
        level: measuredLevelSchema,
    }),
    z.object({
        value: z.null(),
        unit: unitSchema,
        level: z.literal('unavailable'),
    }),
])
export type Reading = z.infer<typeof readingSchema>
export type ReadingLevel = Reading['level']

export const serviceStatusSchema = z.enum(['up', 'degraded', 'down'])
export type ServiceStatus = z.infer<typeof serviceStatusSchema>

export const serviceReportSchema = z.object({
    service: z.string(),
    status: serviceStatusSchema,
    level: measuredLevelSchema,
    since: instantSchema,
})
export type ServiceReport = z.infer<typeof serviceReportSchema>

export const systemStatusSchema = z.object({
    identity: z.object({
        platformVersion: z.string().nullable(),
        releaseChannel: releaseChannelSchema.nullable(),
        coreUptime: readingSchema,
        hostUptime: readingSchema,
        controllerId: z.string(),
        hardware: z
            .discriminatedUnion('kind', [
                z.object({ kind: z.literal('model'), name: z.string() }),
                z.object({ kind: z.literal('architecture'), name: z.string() }),
            ])
            .nullable(),
    }),
    host: z.object({
        cpu: readingSchema,
        cpuTemperature: readingSchema,
        memoryUsed: readingSchema,
        memoryTotal: readingSchema,
    }),
    storage: z.object({
        diskTotal: readingSchema,
        diskUsed: readingSchema,
        diskFree: readingSchema,
        databaseSize: readingSchema,
        historyUsage: readingSchema,
        historyBudget: readingSchema,
        freeSpaceFloor: readingSchema,
    }),
    services: z.array(serviceReportSchema),
    /**
     * Whether the Controller clock is trustworthy (ADR-0048); Time triggers
     * pause while it isn't. Absent from a Controller that predates it.
     */
    trustworthyTime: z.boolean().optional(),
    /**
     * A restore put this Home on another Controller, which retired this one
     * (NEM-480): it no longer calls Convex. Absent from a Controller that
     * predates it.
     */
    replaced: z.boolean().optional(),
})
export type SystemStatus = z.infer<typeof systemStatusSchema>
