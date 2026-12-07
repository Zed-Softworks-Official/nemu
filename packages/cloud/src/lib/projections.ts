import { ProjectionError } from '@nemu/protocol/relay-crypto'
import type { QueryCtx } from '../functions/_generated/server'
import { decodePublicKey } from './controllerChallenge'
import { codedError } from './errors'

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

export function verified<T>(verify: () => T): T {
    try {
        return verify()
    } catch (error) {
        if (error instanceof ProjectionError) throw projectionError(error.code)
        throw error
    }
}
