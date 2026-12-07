import { z } from 'zod'

import { instantSchema, serviceStatusSchema } from './system-status.ts'

export const healthTrendSampleSchema = z.object({
    at: instantSchema,
    cpuPercent: z.number().nullable(),
    cpuTemperatureCelsius: z.number().nullable(),
    memoryUsedBytes: z.number().nullable(),
    diskUsedBytes: z.number().nullable(),
})
export type HealthTrendSample = z.infer<typeof healthTrendSampleSchema>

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

export const healthTrendPageSchema = healthTrendSchema.extend({
    more: z.boolean(),
})
export type HealthTrendPage = z.infer<typeof healthTrendPageSchema>
