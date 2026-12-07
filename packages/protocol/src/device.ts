import { z } from 'zod'
import { deviceLimitsSchema } from './device-limits.ts'

export const deviceStateSchema = z.record(z.string(), z.unknown())
export type DeviceState = z.infer<typeof deviceStateSchema>

export const deviceProtocolSchema = z.enum(['zigbee', 'matter'])
export type DeviceProtocol = z.infer<typeof deviceProtocolSchema>

export const deviceTypeSchema = z.enum([
    'light',
    'switch',
    'strip',
    'lock',
    'cover',
    'fan',
    'climate',
    'contact',
    'occupancy',
    'sensor',
    'other',
])
export type DeviceType = z.infer<typeof deviceTypeSchema>

export const deviceSchema = z.object({
    id: z.string(),
    name: z.string(),
    type: deviceTypeSchema.catch('other'),
    protocol: deviceProtocolSchema.optional(),
    model: z.string().optional(),
    roomId: z.string().nullable().optional(),
    online: z.boolean(),
    externalId: z.string().optional(),
    componentRooms: z.record(z.string(), z.string()).optional(),
    limits: deviceLimitsSchema.optional().catch(undefined),
    state: deviceStateSchema
        .nullish()
        .transform((value): DeviceState | undefined => value ?? undefined),
})
export type Device = z.infer<typeof deviceSchema>

export function parseDeviceList(value: unknown): Device[] {
    if (!Array.isArray(value)) return []
    const devices: Device[] = []
    for (const item of value) {
        const parsed = deviceSchema.safeParse(item)
        if (parsed.success) devices.push(parsed.data)
    }
    return devices
}

export const roomSchema = z.object({
    id: z.string(),
    name: z.string(),
    sortOrder: z.number().optional(),
})
export type Room = z.infer<typeof roomSchema>
