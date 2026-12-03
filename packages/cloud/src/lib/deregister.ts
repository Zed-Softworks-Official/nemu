import type { Id, TableNames } from '../functions/_generated/dataModel'
import type { MutationCtx } from '../functions/_generated/server'
import { CONTROLLER_TABLES, type ControllerTable } from './controllerTables'

// Deregistering a Controller (ADR-0045, NEM-370): when a Home leaves the
// Canary channel, its Controller deletes every row it has in the Canary
// Convex. Each reader takes up to `limit` of one table's rows for that
// Controller.

type Reader = (
    ctx: MutationCtx,
    controllerId: string,
    limit: number
) => Promise<Array<{ _id: Id<TableNames> }>>

const CONTROLLER_ROWS: Record<ControllerTable, Reader> = {
    spentControllerChallenges: (ctx, controllerId, limit) =>
        ctx.db
            .query('spentControllerChallenges')
            .withIndex('by_controller', (q) =>
                q.eq('controllerId', controllerId)
            )
            .take(limit),
    membershipRoutes: (ctx, controllerId, limit) =>
        ctx.db
            .query('membershipRoutes')
            .withIndex('by_membership', (q) =>
                q.eq('controllerId', controllerId)
            )
            .take(limit),
    invitations: (ctx, controllerId, limit) =>
        ctx.db
            .query('invitations')
            .withIndex('by_invitation', (q) =>
                q.eq('controllerId', controllerId)
            )
            .take(limit),
    relayMessages: (ctx, controllerId, limit) =>
        ctx.db
            .query('relayMessages')
            .withIndex('by_controller_and_kind', (q) =>
                q.eq('controllerId', controllerId)
            )
            .take(limit),
    setupOffers: (ctx, controllerId, limit) =>
        ctx.db
            .query('setupOffers')
            .withIndex('by_controller', (q) =>
                q.eq('controllerId', controllerId)
            )
            .take(limit),
    openClaimWindows: (ctx, controllerId, limit) =>
        ctx.db
            .query('openClaimWindows')
            .withIndex('by_controller', (q) =>
                q.eq('controllerId', controllerId)
            )
            .take(limit),
    controllers: (ctx, controllerId, limit) =>
        ctx.db
            .query('controllers')
            .withIndex('by_controller_id', (q) =>
                q.eq('controllerId', controllerId)
            )
            .take(limit),
}

/**
 * Deletes up to `limit` of the Controller's rows, in table order. Returns
 * how many it deleted; fewer than `limit` means none are left.
 */
export async function deleteControllerRows(
    ctx: MutationCtx,
    controllerId: string,
    limit: number
): Promise<number> {
    let deleted = 0
    for (const table of CONTROLLER_TABLES) {
        if (deleted === limit) break
        const rows = await CONTROLLER_ROWS[table](
            ctx,
            controllerId,
            limit - deleted
        )
        for (const row of rows) {
            await ctx.db.delete(row._id)
        }
        deleted += rows.length
    }
    return deleted
}
