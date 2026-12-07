import {
    type SignedMembershipProjection,
    signedMembershipProjectionSchema,
    supersedesProjection,
    verifyMembershipProjection,
} from '@nemu/protocol/relay-crypto'
import { v } from 'convex/values'
import type { Doc } from '../functions/_generated/dataModel'
import type { MutationCtx, QueryCtx } from '../functions/_generated/server'
import {
    type PublishOutcome,
    projectionError,
    publishingControllerKey,
    verified,
} from './projections'

export const membershipRoutingStateValidator = v.union(
    v.literal('active'),
    v.literal('ended')
)

export const signedMembershipProjectionValidator = v.object({
    projection: v.object({
        controllerId: v.string(),
        identityEpoch: v.number(),
        membershipId: v.string(),
        accountId: v.string(),
        state: membershipRoutingStateValidator,
        role: v.union(v.literal('owner'), v.literal('member')),
        sequence: v.number(),
        accessClientIds: v.array(v.string()),
    }),
    signature: v.string(),
})

export function toSignedProjection(
    route: Doc<'membershipRoutes'>
): SignedMembershipProjection | null {
    if (route.role === undefined) return null
    return {
        projection: {
            controllerId: route.controllerId,
            identityEpoch: route.identityEpoch,
            membershipId: route.membershipId,
            accountId: route.accountId,
            state: route.state,
            role: route.role,
            sequence: route.sequence,
            accessClientIds: route.accessClientIds,
        },
        signature: route.signature,
    }
}

export async function publishProjection(
    ctx: MutationCtx,
    signed: unknown,
    sessionControllerId: string
): Promise<PublishOutcome> {
    const parsed = signedMembershipProjectionSchema.safeParse(signed)
    if (!parsed.success) throw projectionError('malformed')
    const { controllerId } = parsed.data.projection
    const key = await publishingControllerKey(
        ctx,
        controllerId,
        sessionControllerId
    )
    const projection = verified(() =>
        verifyMembershipProjection(parsed.data, controllerId, key)
    )

    const current = await ctx.db
        .query('membershipRoutes')
        .withIndex('by_membership', (q) =>
            q
                .eq('controllerId', projection.controllerId)
                .eq('membershipId', projection.membershipId)
        )
        .unique()
    if (!supersedesProjection(projection, current)) return 'stale'

    const row = {
        ...projection,
        signature: parsed.data.signature,
    }
    if (current) {
        await ctx.db.replace(current._id, row)
    } else {
        await ctx.db.insert('membershipRoutes', row)
    }
    return 'stored'
}

export async function currentEpoch(
    ctx: QueryCtx,
    controllerId: string
): Promise<number | null> {
    const newest = await ctx.db
        .query('membershipRoutes')
        .withIndex('by_controller_and_epoch', (q) =>
            q.eq('controllerId', controllerId)
        )
        .order('desc')
        .first()
    return newest?.identityEpoch ?? null
}

export async function routesAccessClient(
    ctx: QueryCtx,
    controllerId: string,
    accountId: string,
    accessClientId: string
): Promise<boolean> {
    const epoch = await currentEpoch(ctx, controllerId)
    if (epoch === null) return false
    const routes = await ctx.db
        .query('membershipRoutes')
        .withIndex('by_controller_and_account', (q) =>
            q.eq('controllerId', controllerId).eq('accountId', accountId)
        )
        .collect()
    return routes.some(
        (route) =>
            route.state === 'active' &&
            route.identityEpoch === epoch &&
            route.accessClientIds.includes(accessClientId)
    )
}

export async function membershipFor(
    ctx: QueryCtx,
    controllerId: string,
    membershipId: string,
    accountId: string
): Promise<SignedMembershipProjection | null> {
    const route = await ctx.db
        .query('membershipRoutes')
        .withIndex('by_membership', (q) =>
            q.eq('controllerId', controllerId).eq('membershipId', membershipId)
        )
        .unique()
    if (!route || route.accountId !== accountId) return null
    return toSignedProjection(route)
}
