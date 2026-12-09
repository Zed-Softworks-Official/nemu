import { z } from 'zod'
import { automationPushSchemas } from './automations.ts'
import {
    capabilityChangeEventSchema,
    capabilitySnapshotEventSchema,
} from './capability.ts'
import { commissioningStepEventSchema } from './commissioning-progress.ts'
import { type DeviceState, deviceSchema, deviceStateSchema } from './device.ts'
import { accessClientApprovalEventSchema } from './local-pairing.ts'

export const deviceEventSchema = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('deviceState'),
        deviceId: z.string(),
        state: deviceStateSchema
            .nullish()
            .transform((value): DeviceState => value ?? {}),
    }),
    z.object({
        type: z.literal('deviceJoined'),
        device: deviceSchema,
    }),
    z.object({
        type: z.literal('deviceLeft'),
        deviceId: z.string(),
    }),
    z.object({
        type: z.literal('interview'),
        externalId: z.string(),
        status: z.enum(['started', 'successful', 'failed']),
        error: z.string().optional(),
        message: z.string().optional(),
    }),
    z.object({
        type: z.literal('commissionProgress'),
        stage: z.string(),
        message: z.string().optional(),
    }),
    z.object({
        type: z.literal('resync'),
    }),
    z.object({
        type: z.literal('health'),
        mqtt: z.boolean(),
        zigbee: z.boolean(),
        matter: z.boolean().optional(),
        db: z.boolean(),
    }),
    z.object({
        type: z.literal('commandResult'),
        requestId: z.string(),
        ok: z.boolean(),
        outcome: z.string().optional(),
        error: z
            .object({
                code: z.string(),
                message: z.string(),
            })
            .optional(),
    }),
    capabilitySnapshotEventSchema,
    capabilityChangeEventSchema,
    commissioningStepEventSchema,
    accessClientApprovalEventSchema,
    ...automationPushSchemas,
])
export type DeviceEvent = z.infer<typeof deviceEventSchema>
