import { z } from 'zod'
import { deviceLimitsSchema } from './device-limits.ts'

export const deviceStateSchema = z.record(z.string(), z.unknown())
export type DeviceState = z.infer<typeof deviceStateSchema>

export const deviceProtocolSchema = z.enum(['zigbee', 'matter'])
export type DeviceProtocol = z.infer<typeof deviceProtocolSchema>

/**
 * Chooses how a Device is shown (ADR-0040). A client reads a value it doesn't
 * know as `other`, so adding a value is not a protocol-incompatible change.
 */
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
    // Optional so clients keep working against cores that predate Matter.
    protocol: deviceProtocolSchema.optional(),
    model: z.string().optional(),
    roomId: z.string().nullable().optional(),
    online: z.boolean(),
    externalId: z.string().optional(),
    /** Components assigned to a Room other than the Device's, by Component ID. */
    componentRooms: z.record(z.string(), z.string()).optional(),
    /** The Device's own value limits, when it reports any. */
    limits: deviceLimitsSchema.optional().catch(undefined),
    state: deviceStateSchema
        .nullish()
        .transform((value): DeviceState | undefined => value ?? undefined),
})
export type Device = z.infer<typeof deviceSchema>

/** Keep a usable list when one row fails validation. */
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
