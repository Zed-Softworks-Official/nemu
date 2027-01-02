import type { Id, TableNames } from '../functions/_generated/dataModel'
import type { MutationCtx } from '../functions/_generated/server'
import { deleteBackup } from './cloudBackups'
import { CONTROLLER_TABLES, type ControllerTable } from './controllerTables'

type DeregisteredTable = Exclude<ControllerTable, 'spentControllerChallenges'>

const DEREGISTERED_TABLES = CONTROLLER_TABLES.filter(
    (table): table is DeregisteredTable => table !== 'spentControllerChallenges'
)

type Reader = (
    ctx: MutationCtx,
    controllerId: string,
    limit: number
) => Promise<Array<{ _id: Id<TableNames> }>>

const CONTROLLER_ROWS: Record<DeregisteredTable, Reader> = {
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
    cloudBackups: (ctx, controllerId, limit) =>
        ctx.db
            .query('cloudBackups')
            .withIndex('by_controller_and_created_at', (q) =>
                q.eq('controllerId', controllerId)
            )
            .take(limit),
    cloudBackupHomes: (ctx, controllerId, limit) =>
        ctx.db
            .query('cloudBackupHomes')
            .withIndex('by_controller', (q) =>
                q.eq('controllerId', controllerId)
            )
            .take(limit),
    hostedHomes: (ctx, controllerId, limit) =>
        ctx.db
            .query('hostedHomes')
            .withIndex('by_controller', (q) =>
                q.eq('controllerId', controllerId)
            )
            .take(limit),
    healthPushTokens: (ctx, controllerId, limit) =>
        ctx.db
            .query('healthPushTokens')
            .withIndex('by_controller_and_access_client', (q) =>
                q.eq('controllerId', controllerId)
            )
            .take(limit),
    homeUsage: (ctx, controllerId, limit) =>
        ctx.db
            .query('homeUsage')
            .withIndex('by_controller_and_month', (q) =>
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

export async function deleteControllerRows(
    ctx: MutationCtx,
    controllerId: string,
    limit: number
): Promise<number> {
    let deleted = 0
    for (const table of DEREGISTERED_TABLES) {
        if (deleted === limit) break
        const rows = await CONTROLLER_ROWS[table](
            ctx,
            controllerId,
            limit - deleted
        )
        for (const row of rows) {
            if (table === 'cloudBackups') {
                const backup = await ctx.db.get(row._id as Id<'cloudBackups'>)
                if (backup) await deleteBackup(ctx, backup)
            } else {
                await ctx.db.delete(row._id)
            }
        }
        deleted += rows.length
    }
    return deleted
}
