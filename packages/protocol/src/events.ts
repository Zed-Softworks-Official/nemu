import { z } from 'zod'
import { automationPushSchemas } from './automations.ts'
import {
    capabilityChangeEventSchema,
    capabilitySnapshotEventSchema,
} from './capability.ts'
import { commissioningStepEventSchema } from './commissioning-progress.ts'
import { accessClientApprovalEventSchema } from './local-pairing.ts'

export const deviceEventSchema = z.discriminatedUnion('type', [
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
