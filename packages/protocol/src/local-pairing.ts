// Local pairing without a Pairing code (ADR-0039, NEM-159): the shapes
// around the signed start and the sealed pair request. The bytes those
// carry, and the transcripts both sides sign, are defined and documented in
// `relay-crypto/local-pairing.ts`.
//
// Flow, as handshake messages on a Local link:
//   startPairing                           -> SignedPairingStart
//   pair { request: SealedPairRequest }    -> PairResponse
//   getApprovalStatus { approvalId }       -> AccessClientApprovalStatus
// Restore a Home on an unclaimed Controller (NEM-146) takes a signed run:
//   beginHomeRestore { runId, sealedKey? } -> restoreUpload
//   uploadHomeRestorePiece { ... }         -> restoreProgress
//   getHomeRestoreOutcome                  -> restoreOutcome
// Approvers list and decide with sealed requests, on a Local link or over
// the Relay.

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

/** Why a pairing without a Pairing code failed. */
export const CONTROLLER_UNREGISTERED_ERROR_CODE = 'controller_unregistered'
export const CONTROLLER_ID_MISMATCH_ERROR_CODE = 'controller_id_mismatch'
export const CLAIM_WINDOW_CLOSED_ERROR_CODE = 'claim_window_closed'
export const NOT_A_MEMBER_ERROR_CODE = 'not_a_member'
export const APPROVAL_DENIED_ERROR_CODE = 'approval_denied'
export const APPROVAL_EXPIRED_ERROR_CODE = 'approval_expired'
export const TOO_MANY_PENDING_APPROVALS_ERROR_CODE =
    'too_many_pending_approvals'

export const LOCAL_PAIRING_ERROR_CODES = [
    /** The Controller has not registered yet: finish install first. */
    CONTROLLER_UNREGISTERED_ERROR_CODE,
    /** The Controller's key does not derive its Controller ID: not your Home. */
    CONTROLLER_ID_MISMATCH_ERROR_CODE,
    /** The Home has no Members and its Claim window has closed. */
    CLAIM_WINDOW_CLOSED_ERROR_CODE,
    /** No Membership, no pending Invitation and no claim for this Account. */
    NOT_A_MEMBER_ERROR_CODE,
    /** An approver denied this Access Client. */
    APPROVAL_DENIED_ERROR_CODE,
    /** Nobody decided within the approval window. */
    APPROVAL_EXPIRED_ERROR_CODE,
    /** The Membership already has the most pending approval requests. */
    TOO_MANY_PENDING_APPROVALS_ERROR_CODE,
] as const

export const localPairingErrorCodeSchema = z.enum(LOCAL_PAIRING_ERROR_CODES)
export type LocalPairingErrorCode = z.infer<typeof localPairingErrorCodeSchema>

export function isLocalPairingErrorCode(
    value: unknown
): value is LocalPairingErrorCode {
    return localPairingErrorCodeSchema.safeParse(value).success
}

/** The Access grant a successful pairing returns. */
export const pairingGrantSchema = pairingConfirmResponseSchema
export type PairingGrant = z.infer<typeof pairingGrantSchema>

/** Answer to a sealed pair request. */
export const pairResponseSchema = z.discriminatedUnion('outcome', [
    /**
     * A First-Owner claim, an Owner's or a Member's Account, or an accepted
     * Invitation. A
     * First-Owner claim also carries the Home's new Recovery Key, sealed
     * under the pair request's reply key (base64url); nothing else ever
     * does.
     */
    pairingGrantSchema.extend({
        outcome: z.literal('paired'),
        recoveryKey: z.string().min(1).optional(),
    }),
    /**
     * An approval request: wait on `approvalId`. Core sends none on a Local
     * link; it is kept for pairing over the Relay (ADR-0039).
     */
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

/** An approval request, as approvers see it. */
export const accessClientApprovalSchema = z.object({
    approvalId: z.string().min(1),
    membershipId: z.string().min(1),
    /** The Account's email, so an Owner sees whose device it is. */
    email: z.string(),
    /** The new Access Client's label. */
    label: z.string(),
    createdAt: z.string(),
    expiresAt: z.string(),
    state: accessClientApprovalStateSchema,
})
export type AccessClientApproval = z.infer<typeof accessClientApprovalSchema>

/**
 * The `getApprovalStatus` handshake's answer: what the waiting Access Client
 * sees. Approved carries its Access grant.
 */
export const accessClientApprovalStatusSchema = z.discriminatedUnion('state', [
    z.object({ state: z.literal('pending'), expiresAt: z.string() }),
    pairingGrantSchema.extend({ state: z.literal('approved') }),
    z.object({ state: z.literal('denied') }),
    z.object({ state: z.literal('expired') }),
])
export type AccessClientApprovalStatus = z.infer<
    typeof accessClientApprovalStatusSchema
>

/**
 * `listAccessClientApprovals`: pending requests the caller may decide. An
 * Owner's list covers every Membership.
 */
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

/** `decideAccessClientApproval`, besides its `approvalId`. */
export const decideAccessClientApprovalRequestSchema = z.object({
    decision: accessClientApprovalDecisionSchema,
})
export type DecideAccessClientApprovalRequest = z.infer<
    typeof decideAccessClientApprovalRequestSchema
>

/** The decided request. */
export const decideAccessClientApprovalResponseSchema = z.object({
    approval: accessClientApprovalSchema,
})
export type DecideAccessClientApprovalResponse = z.infer<
    typeof decideAccessClientApprovalResponseSchema
>

/**
 * A request created, decided or expired, pushed on the capability watch of
 * each eligible approver: Owners, and the Access Clients of the requesting
 * Membership. One missed is still in `listAccessClientApprovals`.
 */
export const accessClientApprovalEventSchema = z.object({
    type: z.literal('accessClientApproval'),
    approval: accessClientApprovalSchema,
})
export type AccessClientApprovalEvent = z.infer<
    typeof accessClientApprovalEventSchema
>

/** The same list and decisions over Relay. */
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

/**
 * Channel handoff (ADR-0046): a paired Access Client approves a new Access
 * Client for its own Membership on the other channel's dashboard, on a
 * Local link or over the Relay. The new Access Client's public keys and
 * `nemu-pairing` token reach the approver by a top-level navigation; the
 * Controller pairs them only for the approver's own Account.
 */
export const channelHandoffRequestSchema = z.object({
    type: z.literal('approveChannelHandoff'),
    /** The dashboard the new Access Client belongs to. */
    dashboard: releaseChannelSchema,
    /** The new Access Client's `nemu-pairing` token. */
    pairingToken: z.string().min(1),
    /** The new Access Client's Ed25519 public key, base64url. */
    signingKey: z.string().min(1),
    /** The new Access Client's X25519 public key, base64url. */
    encryptionKey: z.string().min(1),
})
export type ChannelHandoffRequest = z.infer<typeof channelHandoffRequestSchema>

/**
 * The new Access Client's grant, bound to keys only it holds, and the
 * Controller's encryption key signed by its identity key (NEM-379), so the
 * new Access Client doesn't take that key on the approver's word.
 */
export const approvedChannelHandoffSchema = pairingGrantSchema.extend({
    /** base64url. */
    controllerEncryptionKey: z.string().min(1),
    /** base64url. */
    controllerEncryptionKeySignature: z.string().min(1),
})
export type ApprovedChannelHandoff = z.infer<
    typeof approvedChannelHandoffSchema
>

export const channelHandoffReplySchema = approvedChannelHandoffSchema.extend({
    type: z.literal('channelHandoff'),
})

/**
 * Pairing on a Local link (ADR-0039, ADR-0044): what a client with no
 * Access grant yet sends, so it is not sealed. Core runs these only on a
 * Local link. A signed run starts with `startPairing` and ends with `pair`;
 * a Recovery Key run starts with `startPairing` naming the secret, then
 * exchanges keys and confirms. A waiting Access Client reads its approval.
 */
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
    /** Restore a Home on an unclaimed Controller (NEM-146). */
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

/** Core's reply to a pairing handshake, or its refusal. */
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
