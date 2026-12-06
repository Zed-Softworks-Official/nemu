import type { QueryCtx } from '../functions/_generated/server'
import { codedError } from './errors'
import { currentEpoch } from './membershipRoutes'

// A restored Home is a new Controller instance under the same Controller ID
// and key (ADR-0013, NEM-147). It runs at a higher identity epoch and
// republishes every Membership routing projection under it, signed. Each
// Controller session states the epoch its instance runs at, and Convex
// refuses one older than the newest epoch the Controller has signed a
// projection under: the instance the restore retired. Only signed
// projections raise the epoch, so a stated epoch can never retire another
// instance; at worst a session states too low an epoch and is refused.

/** The epoch of a Home never restored, and of a Core that states none. */
export const INITIAL_IDENTITY_EPOCH = 1

/** A stated identity epoch, or null when it is not a positive whole number. */
export function parseIdentityEpoch(value: unknown): number | null {
    if (value === undefined) return INITIAL_IDENTITY_EPOCH
    return typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= INITIAL_IDENTITY_EPOCH
        ? value
        : null
}

/** Whether the instance at `identityEpoch` is one a restore retired. */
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
