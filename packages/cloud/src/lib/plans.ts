import { PLANS, type Plan, TRIAL_PLAN } from '@nemu/protocol/plans'
import { type Infer, v } from 'convex/values'
import { literals } from 'convex-helpers/validators'
import type { Doc } from '../functions/_generated/dataModel'
import type { QueryCtx } from '../functions/_generated/server'
import { currentEpoch } from './membershipRoutes'
import { isTrialActive, trialOf } from './trials'

export { PLANS, type Plan }

export const planValidator = literals(...PLANS)

export const subscriptionValidator = v.object({
    interval: v.union(v.literal('month'), v.literal('annual'), v.null()),
    status: v.union(v.literal('active'), v.literal('past_due')),
    canceledAt: v.union(v.number(), v.null()),
})

export type AccountSubscription = Infer<typeof subscriptionValidator>

export const PLAN_RETENTION: Record<Plan, number> = {
    community: 0,
    supporter: 2,
    whale: 7,
}

export const CLERK_PLAN_SLUGS: Readonly<Record<string, Plan>> = {
    community: 'community',
    free_user: 'community',
    supporter: 'supporter',
    'nemu-cloud': 'supporter',
    whale: 'whale',
    'nemu-cloud-plus': 'whale',
}

export function planForSlug(slug: string): Plan | null {
    return Object.hasOwn(CLERK_PLAN_SLUGS, slug)
        ? (CLERK_PLAN_SLUGS[slug] as Plan)
        : null
}

export const planRank = (plan: Plan): number => PLANS.indexOf(plan)

export async function planRow(ctx: QueryCtx, accountId: string) {
    return await ctx.db
        .query('accountPlans')
        .withIndex('by_account', (q) => q.eq('accountId', accountId))
        .unique()
}

export function planNow(row: Doc<'accountPlans'> | null): Plan {
    if (!row) return 'community'
    if (row.endsAt !== undefined && row.endsAt <= Date.now()) return 'community'
    return row.plan
}

export async function accountPlan(
    ctx: QueryCtx,
    accountId: string
): Promise<Plan> {
    return planNow(await planRow(ctx, accountId))
}

export async function homeOwners(
    ctx: QueryCtx,
    controllerId: string
): Promise<string[]> {
    const epoch = await currentEpoch(ctx, controllerId)
    if (epoch === null) return []
    const routes = await ctx.db
        .query('membershipRoutes')
        .withIndex('by_controller_and_epoch', (q) =>
            q.eq('controllerId', controllerId).eq('identityEpoch', epoch)
        )
        .collect()
    return routes
        .filter((route) => route.state === 'active' && route.role === 'owner')
        .map((route) => route.accountId)
}

export async function isHomeOwner(
    ctx: QueryCtx,
    controllerId: string,
    accountId: string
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
            route.role === 'owner' &&
            route.identityEpoch === epoch
    )
}

export async function homesOwnedBy(
    ctx: QueryCtx,
    accountId: string
): Promise<string[]> {
    const routes = await ctx.db
        .query('membershipRoutes')
        .withIndex('by_account', (q) => q.eq('accountId', accountId))
        .collect()
    const homes = new Set<string>()
    for (const route of routes) {
        if (route.state !== 'active' || route.role !== 'owner') continue
        if (
            route.identityEpoch !==
            (await currentEpoch(ctx, route.controllerId))
        )
            continue
        homes.add(route.controllerId)
    }
    return [...homes]
}

export type Entitlement = {
    plan: Plan
    retention: number
    source: 'plan' | 'trial' | null
}

export async function homeEntitlement(
    ctx: QueryCtx,
    controllerId: string
): Promise<Entitlement> {
    const owners = await homeOwners(ctx, controllerId)
    let plan: Plan = 'community'
    for (const owner of owners) {
        const ownerPlan = await accountPlan(ctx, owner)
        if (planRank(ownerPlan) > planRank(plan)) plan = ownerPlan
    }
    let source: Entitlement['source'] = plan === 'community' ? null : 'plan'
    if (
        planRank(TRIAL_PLAN) > planRank(plan) &&
        isTrialActive(await trialOf(ctx, controllerId))
    ) {
        plan = TRIAL_PLAN
        source = 'trial'
    }
    return { plan, retention: PLAN_RETENTION[plan], source }
}
