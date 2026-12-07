import { z } from 'zod'
import {
    canonicalUnitSchema,
    capabilityConstraintRevisionSchema,
    capabilityDirectionalitySchema,
    capabilityKindSchema,
    capabilityPhysicalScopeSchema,
    numericCapabilityValueSchema,
    observationEnvelopeSchemaVersionSchema,
} from './capability.ts'
import { commissioningProgressSchema } from './commissioning-progress.ts'
import { deviceStateSchema } from './device.ts'

const onlineSchema = z.enum(['online', 'offline'])

export const bridgeStateSchema = z.strictObject({ state: onlineSchema })
export type BridgeState = z.infer<typeof bridgeStateSchema>

export const bridgeExposeFeatureSchema = z.looseObject({
    type: z.string(),
    name: z.string(),
    property: z.string(),
    access: z.number().int(),
    value_on: z.string().optional(),
    value_off: z.string().optional(),
    value_min: z.number().optional(),
    value_max: z.number().optional(),
})

export const bridgeExposeSchema = z.looseObject({
    type: z.string(),
    features: z.array(bridgeExposeFeatureSchema),
})

export const bridgeDeviceSchema = z.strictObject({
    external_id: z.string().min(1),
    ieee_address: z.string().min(1),
    friendly_name: z.string(),
    type: z.string(),
    supported: z.boolean(),
    definition: z.strictObject({
        model: z.string(),
        description: z.string(),
        exposes: z.array(bridgeExposeSchema),
    }),
})
export type BridgeDevice = z.infer<typeof bridgeDeviceSchema>

export const bridgeDevicesSchema = z.array(bridgeDeviceSchema)

export const bridgeDeviceStateSchema = deviceStateSchema

export const bridgeAvailabilitySchema = z.strictObject({ state: onlineSchema })
export type BridgeAvailability = z.infer<typeof bridgeAvailabilitySchema>

export const bridgeResponseSchema = z.discriminatedUnion('status', [
    z.looseObject({
        status: z.literal('ok'),
        transaction: z.string().optional(),
    }),
    z.looseObject({
        status: z.literal('error'),
        error: z.string(),
        transaction: z.string().optional(),
    }),
])
export type BridgeResponse = z.infer<typeof bridgeResponseSchema>

export const bridgeEventSchema = z.discriminatedUnion('type', [
    z.strictObject({
        type: z.literal('command_failed'),
        data: z.strictObject({
            ieee_address: z.string(),
            transaction: z.string().nullable(),
            error: z.string(),
        }),
    }),
    z.strictObject({
        type: z.literal('device_interview'),
        data: z.strictObject({
            ieee_address: z.string(),
            status: z.enum(['started', 'successful', 'failed']),
            message: z.string().optional(),
            error: z.string().optional(),
        }),
    }),
    z.strictObject({
        type: z.literal('device_leave'),
        data: z.strictObject({ ieee_address: z.string() }),
    }),
    z.strictObject({
        type: z.literal('commission_progress'),
        data: z.strictObject({ stage: z.string(), message: z.string() }),
    }),
])
export type BridgeEvent = z.infer<typeof bridgeEventSchema>

export const bridgeCommissioningSchema = commissioningProgressSchema
export const bridgeCapabilityDeviceSchema = z.strictObject({
    protocol: z.string().min(1),
    externalId: z.string().min(1),
})

export const bridgeCapabilityIdentitySchema = z.strictObject({
    device: bridgeCapabilityDeviceSchema,
    componentPath: z.array(z.string()),
    kind: capabilityKindSchema,
    physicalScope: capabilityPhysicalScopeSchema,
})
export type BridgeCapabilityIdentity = z.input<
    typeof bridgeCapabilityIdentitySchema
>

export const bridgeCapabilityManifestSchema = z.strictObject({
    schemaVersion: z.literal(1),
    supportedObservationEnvelopeVersions: z.array(
        observationEnvelopeSchemaVersionSchema
    ),
    device: bridgeCapabilityDeviceSchema,
    capabilities: z.array(
        z.strictObject({
            identity: bridgeCapabilityIdentitySchema,
            unit: canonicalUnitSchema,
            directionality: capabilityDirectionalitySchema,
            constraintRevisions: z
                .array(capabilityConstraintRevisionSchema)
                .min(1),
        })
    ),
})
export type BridgeCapabilityManifest = z.input<
    typeof bridgeCapabilityManifestSchema
>

export const bridgeObservationReportSchema = z.strictObject({
    schemaVersion: observationEnvelopeSchemaVersionSchema.optional(),
    observationId: z.string().min(1).optional(),
    observedAt: z.iso.datetime({ offset: true }).optional(),
    timeTrust: z.enum(['trustworthy', 'untrustworthy']),
    observations: z.array(
        z.strictObject({
            identity: bridgeCapabilityIdentitySchema,
            capabilityId: z.string().min(1).optional(),
            reset: z.boolean().optional(),
            reading: z.discriminatedUnion('status', [
                z.strictObject({
                    status: z.literal('value'),
                    value: numericCapabilityValueSchema,
                }),
                z.strictObject({ status: z.literal('unavailable') }),
            ]),
        })
    ),
})
export type BridgeObservationReport = z.input<
    typeof bridgeObservationReportSchema
>
