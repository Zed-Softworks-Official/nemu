import { z } from 'zod'

import { instantSchema, serviceStatusSchema } from './system-status.ts'

// The Health trend: 24 hours of the Controller's own health, the same for
// every Membership. LAN `GET /api/system/trend?since=` and Relay
// `getHealthTrend` return it a page at a time. `since` returns only newer
// points.

/** One minute's readings. A reading the host could not take is null, never 0. */
export const healthTrendSampleSchema = z.object({
    at: instantSchema,
    cpuPercent: z.number().nullable(),
    cpuTemperatureCelsius: z.number().nullable(),
    memoryUsedBytes: z.number().nullable(),
    diskUsedBytes: z.number().nullable(),
})
export type HealthTrendSample = z.infer<typeof healthTrendSampleSchema>

/** A service's status changed at `at`. */
export const serviceStatusEventSchema = z.object({
    service: z.string(),
    status: serviceStatusSchema,
    at: instantSchema,
})
export type ServiceStatusEvent = z.infer<typeof serviceStatusEventSchema>

export const healthTrendSchema = z.object({
    samples: z.array(healthTrendSampleSchema),
    events: z.array(serviceStatusEventSchema),
})
export type HealthTrend = z.infer<typeof healthTrendSchema>

/**
 * One reply: at most a few hundred samples, with the events up to the last
 * of them. With `more`, read again with the last sample's `at` as `since`.
 */
export const healthTrendPageSchema = healthTrendSchema.extend({
    more: z.boolean(),
})
export type HealthTrendPage = z.infer<typeof healthTrendPageSchema>
