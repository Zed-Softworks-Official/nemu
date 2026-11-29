import {
    type InvitationProjection,
    ProjectionError,
    signedInvitationProjectionSchema,
    supersedesProjection,
    verifyInvitationProjection,
} from '@nemu/protocol/relay-crypto'
import type { MutationCtx, QueryCtx } from '../functions/_generated/server'
import {
    controllerFor,
    currentEpoch,
    decodeBase64,
    type PublishOutcome,
    projectionError,
} from './membershipRoutes'

// Signed Invitation projections (ADR-0005, NEM-135). The Controller is the
// only Invitation authority: an Invitation is its pending Member. Convex
// keeps the latest signed projection per Invitation, checked against the
// Controller's registered key, and lists the pending ones to the invitee by
// email. Nothing here makes, revokes or accepts an Invitation.

/**
 * Stores an Invitation projection the session Controller signed, if it is
 * newer than the one held for its Invitation.
 */
export async function publishInvitation(
    ctx: MutationCtx,
    signed: unknown,
    sessionControllerId: string
): Promise<PublishOutcome> {
    const parsed = signedInvitationProjectionSchema.safeParse(signed)
    if (!parsed.success) throw projectionError('malformed')
    const { controllerId } = parsed.data.projection
    if (controllerId !== sessionControllerId) {
        throw projectionError('wrong_controller')
    }
    const controller = await controllerFor(ctx, controllerId)
    if (!controller) throw projectionError('unknown_controller')
    const key = decodeBase64(controller.publicKey)
    if (key === null || key.length !== 32)
        throw projectionError('bad_signature')

    let projection: InvitationProjection
    try {
        projection = verifyInvitationProjection(parsed.data, controllerId, key)
    } catch (error) {
        if (error instanceof ProjectionError) throw projectionError(error.code)
        throw error
    }

    const current = await ctx.db
        .query('invites')
        .withIndex('by_invitation', (q) =>
            q
                .eq('controllerId', projection.controllerId)
                .eq('invitationId', projection.invitationId)
        )
        .unique()
    if (!supersedesProjection(projection, current)) return 'stale'

    const row = { ...projection, signature: parsed.data.signature }
    if (current) {
        await ctx.db.replace(current._id, row)
    } else {
        await ctx.db.insert('invites', row)
    }
    return 'stored'
}

export type PendingInvitation = {
    controllerId: string
    invitationId: string
    homeName: string
}

/**
 * The pending Invitations for this email. One from before a restore (an
 * older identity epoch than the Home's Memberships) is no longer the
 * Controller's, so it is left out.
 */
export async function pendingInvitationsFor(
    ctx: QueryCtx,
    email: string
): Promise<PendingInvitation[]> {
    const rows = await ctx.db
        .query('invites')
        .withIndex('by_email_and_state', (q) =>
            q.eq('email', email).eq('state', 'pending')
        )
        .take(50)
    const results: PendingInvitation[] = []
    for (const row of rows) {
        const epoch = await currentEpoch(ctx, row.controllerId)
        if (epoch !== null && row.identityEpoch < epoch) continue
        const controller = await controllerFor(ctx, row.controllerId)
        if (!controller) continue
        results.push({
            controllerId: row.controllerId,
            invitationId: row.invitationId,
            homeName: controller.name,
        })
    }
    return results
}
