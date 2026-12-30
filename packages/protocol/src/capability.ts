import { z } from 'zod'

const MAX_FIXED_POINT_SCALE = 9
const MAX_ENVELOPE_SCHEMA_VERSION = 65_535
const MAX_RELATIVE_ERROR_PPM = 1_000_000

const nonEmptyIdSchema = z.string().trim().min(1).max(255)

export const capabilityIdSchema = nonEmptyIdSchema.brand<'CapabilityId'>()
export type CapabilityId = z.infer<typeof capabilityIdSchema>

export const capabilityConstraintRevisionIdSchema =
    nonEmptyIdSchema.brand<'CapabilityConstraintRevisionId'>()
export type CapabilityConstraintRevisionId = z.infer<
    typeof capabilityConstraintRevisionIdSchema
>

export const capabilityKindSchema = z.enum([
    'power',
    'importedEnergy',
    'exportedEnergy',
    'voltage',
    'current',
])
export type CapabilityKind = z.infer<typeof capabilityKindSchema>

export const canonicalUnitSchema = z.enum(['W', 'Wh', 'V', 'A'])
export type CanonicalUnit = z.infer<typeof canonicalUnitSchema>

export const capabilityDirectionalitySchema = z.enum([
    'nonnegative',
    'bidirectional',
])
export type CapabilityDirectionality = z.infer<
    typeof capabilityDirectionalitySchema
>

export const capabilityPhysicalScopeSchema = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('home') }),
    z.strictObject({ kind: z.literal('device') }),
    z.strictObject({
        kind: z.literal('component'),
        componentId: nonEmptyIdSchema,
    }),
])
export type CapabilityPhysicalScope = z.infer<
    typeof capabilityPhysicalScopeSchema
>

const fixedPointIntegerSchema = z.number().int().safe()
const nonnegativeFixedPointIntegerSchema = fixedPointIntegerSchema.nonnegative()

export const fixedPointScaleSchema = z
    .number()
    .int()
    .min(0)
    .max(MAX_FIXED_POINT_SCALE)
export type FixedPointScale = z.infer<typeof fixedPointScaleSchema>

export const capabilityAccuracySchema = z.discriminatedUnion('kind', [
    z.strictObject({
        kind: z.literal('absolute'),
        maximumError: nonnegativeFixedPointIntegerSchema,
    }),
    z.strictObject({
        kind: z.literal('relative'),
        maximumErrorPpm: z.number().int().min(0).max(MAX_RELATIVE_ERROR_PPM),
    }),
    z.strictObject({
        kind: z.literal('absoluteAndRelative'),
        absoluteMaximumError: nonnegativeFixedPointIntegerSchema,
        relativeMaximumErrorPpm: z
            .number()
            .int()
            .min(0)
            .max(MAX_RELATIVE_ERROR_PPM),
    }),
])
export type CapabilityAccuracy = z.infer<typeof capabilityAccuracySchema>

export const capabilityConstraintRevisionSchema = z
    .strictObject({
        revisionId: capabilityConstraintRevisionIdSchema,
        declaredAt: z.iso.datetime({ offset: true }),
        effectiveAt: z.iso.datetime({ offset: true }),
        scale: fixedPointScaleSchema,
        bounds: z.strictObject({
            minimum: fixedPointIntegerSchema,
            maximum: fixedPointIntegerSchema,
        }),
        resolution: z.number().int().safe().positive(),
        freshnessMs: z.number().int().safe().positive(),
        historyAdmission: z.strictObject({
            maximumObservations: z.number().int().safe().positive(),
            intervalMs: z.number().int().safe().positive(),
        }),
        accuracy: capabilityAccuracySchema.optional(),
    })
    .superRefine((revision, context) => {
        if (
            Date.parse(revision.effectiveAt) < Date.parse(revision.declaredAt)
        ) {
            context.addIssue({
                code: 'custom',
                message:
                    'constraint revisions cannot take effect retroactively',
                path: ['effectiveAt'],
            })
        }

        const { minimum, maximum } = revision.bounds
        if (minimum >= maximum) {
            context.addIssue({
                code: 'custom',
                message: 'minimum must be less than maximum',
                path: ['bounds'],
            })
            return
        }

        const span = BigInt(maximum) - BigInt(minimum)
        if (BigInt(revision.resolution) > span) {
            context.addIssue({
                code: 'custom',
                message: 'resolution cannot exceed the bounded value range',
                path: ['resolution'],
            })
        }
    })
export type CapabilityConstraintRevision = z.infer<
    typeof capabilityConstraintRevisionSchema
>

export const numericCapabilityValueSchema = z.strictObject({
    value: fixedPointIntegerSchema,
    scale: fixedPointScaleSchema,
    constraintRevisionId: capabilityConstraintRevisionIdSchema,
})
export type NumericCapabilityValue = z.infer<
    typeof numericCapabilityValueSchema
>

export const observationEnvelopeSchemaVersionSchema = z
    .number()
    .int()
    .min(1)
    .max(MAX_ENVELOPE_SCHEMA_VERSION)
    .brand<'ObservationEnvelopeSchemaVersion'>()
export type ObservationEnvelopeSchemaVersion = z.infer<
    typeof observationEnvelopeSchemaVersionSchema
>

export const capabilityUnavailableReasonSchema = z.enum([
    'neverObserved',
    'explicit',
    'adapterDisconnected',
    'missingInventory',
    'freshnessExpired',
    'manifestRemoved',
])
export type CapabilityUnavailableReason = z.infer<
    typeof capabilityUnavailableReasonSchema
>

export const capabilityAvailabilitySchema = z.discriminatedUnion('status', [
    z.object({ status: z.literal('available') }),
    z.object({
        status: z.literal('unavailable'),
        reason: capabilityUnavailableReasonSchema,
        since: z.iso.datetime({ offset: true }),
    }),
])
export type CapabilityAvailability = z.infer<
    typeof capabilityAvailabilitySchema
>

export const capabilityCurrentStateSchema = z.object({
    capabilityId: capabilityIdSchema,
    device: z.object({
        protocol: z.string().min(1),
        externalId: z.string().min(1),
    }),
    physicalScope: capabilityPhysicalScopeSchema,
    kind: capabilityKindSchema,
    value: numericCapabilityValueSchema.optional(),
    availability: capabilityAvailabilitySchema,
    observedAt: z.iso.datetime({ offset: true }).optional(),
    receivedAt: z.iso.datetime({ offset: true }).optional(),
    revision: z.number().int().nonnegative(),
})
export type CapabilityCurrentState = z.infer<
    typeof capabilityCurrentStateSchema
>

export const capabilitySnapshotEventSchema = z.object({
    type: z.literal('capabilitySnapshot'),
    epoch: z.uuid(),
    revision: z.number().int().nonnegative(),
    capabilities: z.array(capabilityCurrentStateSchema),
})
export type CapabilitySnapshotEvent = z.infer<
    typeof capabilitySnapshotEventSchema
>

export const capabilityChangeEventSchema = z.object({
    type: z.literal('capabilityChange'),
    epoch: z.uuid(),
    revision: z.number().int().nonnegative(),
    state: capabilityCurrentStateSchema,
})
export type CapabilityChangeEvent = z.infer<typeof capabilityChangeEventSchema>
