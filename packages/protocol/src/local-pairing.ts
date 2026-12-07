import { z } from 'zod'

import {
    pairingConfirmResponseSchema,
    pairingExchangeRequestSchema,
    pairingExchangeResponseSchema,
    pairingSecretSchema,
    releaseChannelSchema,
    startPairingResponseSchema,
} from './api.ts'
import {
    homeRestoreHandshakeReplySchemas,
    homeRestoreHandshakeSchemas,
} from './home-backups.ts'
import {
    sealedPairRequestSchema,
    signedPairingStartSchema,
} from './relay-crypto/local-pairing.ts'

export {
    type SealedPairRequest,
    type SignedPairingStart,
    sealedPairRequestSchema,
    signedPairingStartSchema,
} from './relay-crypto/local-pairing.ts'

export const CONTROLLER_UNREGISTERED_ERROR_CODE = 'controller_unregistered'
export const CONTROLLER_ID_MISMATCH_ERROR_CODE = 'controller_id_mismatch'
export const CLAIM_WINDOW_CLOSED_ERROR_CODE = 'claim_window_closed'
export const NOT_A_MEMBER_ERROR_CODE = 'not_a_member'
export const APPROVAL_DENIED_ERROR_CODE = 'approval_denied'
export const APPROVAL_EXPIRED_ERROR_CODE = 'approval_expired'
export const TOO_MANY_PENDING_APPROVALS_ERROR_CODE =
    'too_many_pending_approvals'

export const LOCAL_PAIRING_ERROR_CODES = [
    CONTROLLER_UNREGISTERED_ERROR_CODE,
    CONTROLLER_ID_MISMATCH_ERROR_CODE,
    CLAIM_WINDOW_CLOSED_ERROR_CODE,
    NOT_A_MEMBER_ERROR_CODE,
    APPROVAL_DENIED_ERROR_CODE,
    APPROVAL_EXPIRED_ERROR_CODE,
    TOO_MANY_PENDING_APPROVALS_ERROR_CODE,
] as const

export const localPairingErrorCodeSchema = z.enum(LOCAL_PAIRING_ERROR_CODES)
export type LocalPairingErrorCode = z.infer<typeof localPairingErrorCodeSchema>

export function isLocalPairingErrorCode(
    value: unknown
): value is LocalPairingErrorCode {
    return localPairingErrorCodeSchema.safeParse(value).success
}

export const pairingGrantSchema = pairingConfirmResponseSchema
export type PairingGrant = z.infer<typeof pairingGrantSchema>

export const pairResponseSchema = z.discriminatedUnion('outcome', [
    pairingGrantSchema.extend({
        outcome: z.literal('paired'),
        recoveryKey: z.string().min(1).optional(),
    }),
    z.object({
        outcome: z.literal('awaitingApproval'),
        approvalId: z.string().min(1),
        expiresAt: z.string(),
    }),
])
export type PairResponse = z.infer<typeof pairResponseSchema>

export const accessClientApprovalStateSchema = z.enum([
    'pending',
    'approved',
    'denied',
    'expired',
])
export type AccessClientApprovalState = z.infer<
    typeof accessClientApprovalStateSchema
>

export const accessClientApprovalSchema = z.object({
    approvalId: z.string().min(1),
    membershipId: z.string().min(1),
    email: z.string(),
    label: z.string(),
    createdAt: z.string(),
    expiresAt: z.string(),
    state: accessClientApprovalStateSchema,
})
export type AccessClientApproval = z.infer<typeof accessClientApprovalSchema>

export const accessClientApprovalStatusSchema = z.discriminatedUnion('state', [
    z.object({ state: z.literal('pending'), expiresAt: z.string() }),
    pairingGrantSchema.extend({ state: z.literal('approved') }),
    z.object({ state: z.literal('denied') }),
    z.object({ state: z.literal('expired') }),
])
export type AccessClientApprovalStatus = z.infer<
    typeof accessClientApprovalStatusSchema
>

export const accessClientApprovalsResponseSchema = z.object({
    approvals: z.array(accessClientApprovalSchema),
})
export type AccessClientApprovalsResponse = z.infer<
    typeof accessClientApprovalsResponseSchema
>

export const accessClientApprovalDecisionSchema = z.enum(['approve', 'deny'])
export type AccessClientApprovalDecision = z.infer<
    typeof accessClientApprovalDecisionSchema
>

export const decideAccessClientApprovalRequestSchema = z.object({
    decision: accessClientApprovalDecisionSchema,
})
export type DecideAccessClientApprovalRequest = z.infer<
    typeof decideAccessClientApprovalRequestSchema
>

export const decideAccessClientApprovalResponseSchema = z.object({
    approval: accessClientApprovalSchema,
})
export type DecideAccessClientApprovalResponse = z.infer<
    typeof decideAccessClientApprovalResponseSchema
>

export const accessClientApprovalEventSchema = z.object({
    type: z.literal('accessClientApproval'),
    approval: accessClientApprovalSchema,
})
export type AccessClientApprovalEvent = z.infer<
    typeof accessClientApprovalEventSchema
>

export const accessClientApprovalRelayRequestSchemas = [
    z.object({ type: z.literal('listAccessClientApprovals') }),
    z.object({
        type: z.literal('decideAccessClientApproval'),
        approvalId: z.string().min(1),
        decision: accessClientApprovalDecisionSchema,
    }),
] as const

export const accessClientApprovalRelayReplySchemas = [
    accessClientApprovalsResponseSchema.extend({
        type: z.literal('accessClientApprovals'),
    }),
    decideAccessClientApprovalResponseSchema.extend({
        type: z.literal('accessClientApproval'),
    }),
] as const

export const channelHandoffRequestSchema = z.object({
    type: z.literal('approveChannelHandoff'),
    dashboard: releaseChannelSchema,
    pairingToken: z.string().min(1),
    signingKey: z.string().min(1),
    encryptionKey: z.string().min(1),
})
export type ChannelHandoffRequest = z.infer<typeof channelHandoffRequestSchema>

export const approvedChannelHandoffSchema = pairingGrantSchema.extend({
    controllerEncryptionKey: z.string().min(1),
    controllerEncryptionKeySignature: z.string().min(1),
})
export type ApprovedChannelHandoff = z.infer<
    typeof approvedChannelHandoffSchema
>

export const channelHandoffReplySchema = approvedChannelHandoffSchema.extend({
    type: z.literal('channelHandoff'),
})

export const pairingHandshakeSchema = z.discriminatedUnion('type', [
    z.strictObject({
        type: z.literal('startPairing'),
        secret: pairingSecretSchema.optional(),
    }),
    z.strictObject({
        type: z.literal('pair'),
        request: sealedPairRequestSchema,
    }),
    pairingExchangeRequestSchema.strict().extend({
        type: z.literal('exchangePairingKeys'),
        runId: z.string().min(1),
    }),
    z.strictObject({
        type: z.literal('confirmPairing'),
        runId: z.string().min(1),
        tagA: z.string(),
    }),
    z.strictObject({
        type: z.literal('getApprovalStatus'),
        approvalId: z.string().min(1),
    }),
    ...homeRestoreHandshakeSchemas,
])
export type PairingHandshake = z.infer<typeof pairingHandshakeSchema>

const pairingRefusalSchema = z.object({
    type: z.literal('commandResult'),
    ok: z.literal(false),
    error: z.object({
        code: z.string(),
        message: z.string(),
        details: z.unknown().optional(),
    }),
})

export const pairingHandshakeReplySchema = z.union([
    signedPairingStartSchema.extend({
        type: z.literal('signedPairingStart'),
    }),
    startPairingResponseSchema.extend({
        type: z.literal('recoveryPairingStart'),
    }),
    ...pairResponseSchema.options.map((outcome) =>
        outcome.extend({ type: z.literal('pairOutcome') })
    ),
    pairingExchangeResponseSchema.extend({ type: z.literal('pairingKeys') }),
    pairingGrantSchema.extend({ type: z.literal('paired') }),
    ...accessClientApprovalStatusSchema.options.map((status) =>
        status.extend({ type: z.literal('approvalStatus') })
    ),
    ...homeRestoreHandshakeReplySchemas,
    pairingRefusalSchema,
])
export type PairingHandshakeReply = z.infer<typeof pairingHandshakeReplySchema>
