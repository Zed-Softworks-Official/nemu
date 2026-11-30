import { ProjectionError } from '@nemu/protocol/relay-crypto'
import type { QueryCtx } from '../functions/_generated/server'
import { decodePublicKey } from './controllerChallenge'
import { codedError } from './errors'

// What the signed Membership routing projections (NEM-133) and the signed
// Invitation projections (NEM-135) share: the Controller that may publish
// one, its registered key, and refusals that carry only a code.

export type PublishOutcome = 'stored' | 'stale'

export type ProjectionPublishErrorCode =
    | 'malformed'
    | 'bad_signature'
    | 'wrong_controller'
    | 'unknown_controller'

export function projectionError(code: ProjectionPublishErrorCode) {
    return codedError(code)
}

export async function controllerFor(ctx: QueryCtx, controllerId: string) {
    return await ctx.db
        .query('controllers')
        .withIndex('by_controller_id', (q) =>
            q.eq('controllerId', controllerId)
        )
        .unique()
}

/**
 * The registered key of the Controller a projection names, which must be
 * the Controller whose session is publishing it.
 */
export async function publishingControllerKey(
    ctx: QueryCtx,
    projectionControllerId: string,
    sessionControllerId: string
): Promise<Uint8Array> {
    if (projectionControllerId !== sessionControllerId) {
        throw projectionError('wrong_controller')
    }
    const controller = await controllerFor(ctx, projectionControllerId)
    if (!controller) throw projectionError('unknown_controller')
    const key = decodePublicKey(controller.publicKey)
    if (key === null) throw projectionError('bad_signature')
    return key
}

/** Runs a protocol verifier, turning its refusal into a coded error. */
export function verified<T>(verify: () => T): T {
    try {
        return verify()
    } catch (error) {
        if (error instanceof ProjectionError) throw projectionError(error.code)
        throw error
    }
}
