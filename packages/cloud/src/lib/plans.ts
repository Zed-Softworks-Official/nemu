import type { QueryCtx } from '../functions/_generated/server'
import { currentEpoch } from './membershipRoutes'

// Plans (NEM-462, ADR-0050). A Plan belongs to an Account; a Home's Cloud
// backup entitlement is the best Plan among its Owners, by the latest
// signed routing projections at the Home's current identity epoch.
// Members' Plans never count.

export const PLANS = ['community', 'supporter', 'whale'] as const

export type Plan = (typeof PLANS)[number]

/** How many Cloud backups Convex keeps for a Home on each Plan. */
export const PLAN_RETENTION: Record<Plan, number> = {
    community: 0,
    supporter: 2,
    whale: 7,
}

/**
 * Clerk Billing plan slugs and the Plan each one is. Any other slug,
 * including Clerk's free plan, is Community. The owner must keep this in
 * step with the plans in the Clerk dashboard.
 */
export const CLERK_PLAN_SLUGS: Readonly<Record<string, Plan>> = {
    supporter: 'supporter',
    whale: 'whale',
}

export function planForSlug(slug: unknown): Plan {
    return typeof slug === 'string' && Object.hasOwn(CLERK_PLAN_SLUGS, slug)
        ? (CLERK_PLAN_SLUGS[slug] as Plan)
        : 'community'
}

export function bestPlan(plans: Iterable<Plan>): Plan {
    let best: Plan = 'community'
    for (const plan of plans) {
        if (PLANS.indexOf(plan) > PLANS.indexOf(best)) best = plan
    }
    return best
}

export async function accountPlan(
    ctx: QueryCtx,
    accountId: string
): Promise<Plan> {
    const row = await ctx.db
        .query('accountPlans')
        .withIndex('by_account', (q) => q.eq('accountId', accountId))
        .unique()
    return row?.plan ?? 'community'
}

/** The Accounts with an active Owner route at the Home's current epoch. */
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

/** The Homes where this Account is an Owner now. */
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

export type Entitlement = { plan: Plan; retention: number }

/** The best Plan among the Home's Owners, and the retention it buys. */
export async function homeEntitlement(
    ctx: QueryCtx,
    controllerId: string
): Promise<Entitlement> {
    const owners = await homeOwners(ctx, controllerId)
    const plans: Plan[] = []
    for (const owner of owners) plans.push(await accountPlan(ctx, owner))
    const plan = bestPlan(plans)
    return { plan, retention: PLAN_RETENTION[plan] }
}
