import { z } from 'zod'

export const COMMISSIONING_STEPS = [
    'discovering',
    'connecting',
    'verifying',
    'configuring_network',
    'joining_network',
    'setting_up',
] as const

export const commissioningStepSchema = z.enum(COMMISSIONING_STEPS)
export type CommissioningStep = z.infer<typeof commissioningStepSchema>

export const commissioningFailureReasonSchema = z.enum([
    'unreachable',
    'network_rejected',
    'not_verified',
    'timed_out',
    'unknown',
])
export type CommissioningFailureReason = z.infer<
    typeof commissioningFailureReasonSchema
>

const activeProgress = {
    status: z.literal('active'),
    step: commissioningStepSchema,
}
const completedProgress = { status: z.literal('completed') }
const failedProgress = {
    status: z.literal('failed'),
    step: commissioningStepSchema,
    reason: commissioningFailureReasonSchema,
}

export const commissioningProgressSchema = z.discriminatedUnion('status', [
    z.strictObject(activeProgress),
    z.strictObject(completedProgress),
    z.strictObject(failedProgress),
])
export type CommissioningProgress = z.infer<typeof commissioningProgressSchema>

const eventType = { type: z.literal('commissioningStep') }

export const commissioningStepEventSchema = z.discriminatedUnion('status', [
    z.strictObject({ ...eventType, ...activeProgress }),
    z.strictObject({ ...eventType, ...completedProgress }),
    z.strictObject({ ...eventType, ...failedProgress }),
])
export type CommissioningStepEvent = z.infer<
    typeof commissioningStepEventSchema
>
