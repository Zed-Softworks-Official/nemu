import { z } from 'zod'

import { releaseChannelSchema } from './api.ts'

const unitSchema = z.enum(['percent', 'celsius', 'bytes', 'seconds'])
const measuredLevelSchema = z.enum(['ok', 'warning', 'critical'])

export const instantSchema = z.iso.datetime({ offset: true })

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

export const serviceRestartSchema = z.object({
    trigger: z.enum(['owner', 'automatic']),
    startedAt: instantSchema,
    outcome: z.enum(['running', 'worked', 'failed']),
    finishedAt: instantSchema.optional(),
})
export type ServiceRestart = z.infer<typeof serviceRestartSchema>

export const serviceReportSchema = z.object({
    service: z.string(),
    status: serviceStatusSchema,
    level: measuredLevelSchema,
    since: instantSchema,
    restartable: z.boolean().default(false),
    latestRestart: serviceRestartSchema.nullable().default(null),
    gaveUp: z.boolean().default(false),
})
export type ServiceReport = z.infer<typeof serviceReportSchema>

export const zigbeeCoordinatorSchema = z.enum(['found', 'notFound', 'unclear'])
export type ZigbeeCoordinator = z.infer<typeof zigbeeCoordinatorSchema>

export const systemStatusSchema = z.object({
    identity: z.object({
        platformVersion: z.string().nullable(),
        osVersion: z.string().nullable().default(null),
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
    zigbeeCoordinator: zigbeeCoordinatorSchema.nullable().default(null),
    trustworthyTime: z.boolean(),
    replaced: z.boolean(),
})
export type SystemStatus = z.infer<typeof systemStatusSchema>
