import type { QueryCtx } from '../functions/_generated/server'
import { codedError } from './errors'
import { currentEpoch } from './membershipRoutes'

export const INITIAL_IDENTITY_EPOCH = 1

export function parseIdentityEpoch(value: unknown): number | null {
    if (value === undefined) return INITIAL_IDENTITY_EPOCH
    return typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= INITIAL_IDENTITY_EPOCH
        ? value
        : null
}

export async function isRetiredEpoch(
    ctx: QueryCtx,
    controllerId: string,
    identityEpoch: number
): Promise<boolean> {
    const current = await currentEpoch(ctx, controllerId)
    return current !== null && identityEpoch < current
}

export function retiredEpochError() {
    return codedError('retired_epoch')
}
