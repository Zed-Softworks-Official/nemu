import {
    BILLING_INTERVALS,
    PLAN_CATALOG,
    PLANS,
    type Plan,
    TRIAL_PLAN,
} from '@nemu/protocol/plans'
import { type Infer, v } from 'convex/values'
import { literals } from 'convex-helpers/validators'
import type { Doc } from '../functions/_generated/dataModel'
import type { QueryCtx } from '../functions/_generated/server'
import { currentEpoch } from './membershipRoutes'
import { controllerFor } from './projections'
import { rollout } from './rollout'
import { isTrialActive, trialOf } from './trials'

export { PLANS, type Plan }

export const planValidator = literals(...PLANS)

export const choiceValidator = v.object({
    plan: planValidator,
    interval: literals(...BILLING_INTERVALS),
})

export const standingFields = {
    plan: planValidator,
    endsAt: v.optional(v.number()),
    next: v.optional(choiceValidator),
    subscription: v.optional(
        v.object({
            interval: literals(...BILLING_INTERVALS),
            status: literals('active', 'past_due'),
            periodEnd: v.number(),
        })
    ),
}

const standingValidator = v.object(standingFields)

export type PlanStanding = Infer<typeof standingValidator>

export const planRank = (plan: Plan): number => PLANS.indexOf(plan)

export async function planRow(ctx: QueryCtx, accountId: string) {
    return await ctx.db
        .query('accountPlans')
        .withIndex('by_account', (q) => q.eq('accountId', accountId))
        .unique()
}

export async function accountDeletion(ctx: QueryCtx, accountId: string) {
    return await ctx.db
        .query('deletedAccounts')
        .withIndex('by_account', (q) => q.eq('accountId', accountId))
        .unique()
}

export function planNow(row: Doc<'accountPlans'> | null): Plan {
    if (!row) return 'community'
    if (row.endsAt !== undefined && row.endsAt <= Date.now()) {
        return row.next?.plan ?? 'community'
    }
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

export async function homeRole(
    ctx: QueryCtx,
    controllerId: string,
    accountId: string
): Promise<'owner' | 'member' | null> {
    const epoch = await currentEpoch(ctx, controllerId)
    if (epoch === null) return null
    const routes = await ctx.db
        .query('membershipRoutes')
        .withIndex('by_controller_and_account', (q) =>
            q.eq('controllerId', controllerId).eq('accountId', accountId)
        )
        .collect()
    const current = routes.filter(
        (route) => route.state === 'active' && route.identityEpoch === epoch
    )
    if (current.length === 0) return null
    return current.some((route) => route.role === 'owner') ? 'owner' : 'member'
}

export async function isHomeOwner(
    ctx: QueryCtx,
    controllerId: string,
    accountId: string
): Promise<boolean> {
    return (await homeRole(ctx, controllerId, accountId)) === 'owner'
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

export async function chosenHomes(
    ctx: QueryCtx,
    accountId: string
): Promise<Array<Doc<'hostedHomes'>>> {
    const rows = await ctx.db
        .query('hostedHomes')
        .withIndex('by_account', (q) => q.eq('accountId', accountId))
        .collect()
    return rows.sort((a, b) => a.rank - b.rank)
}

async function byRegistration(
    ctx: QueryCtx,
    controllerIds: string[]
): Promise<string[]> {
    const homes = []
    for (const controllerId of controllerIds) {
        const controller = await controllerFor(ctx, controllerId)
        if (controller) homes.push(controller)
    }
    return homes
        .sort(
            (a, b) =>
                a.registeredAt - b.registeredAt ||
                (a.controllerId < b.controllerId ? -1 : 1)
        )
        .map((home) => home.controllerId)
}

export async function coveredHomes(
    ctx: QueryCtx,
    accountId: string
): Promise<string[]> {
    const plan = await accountPlan(ctx, accountId)
    if (plan === 'community') return []
    const owned = await homesOwnedBy(ctx, accountId)
    const limit = PLAN_CATALOG[plan].homes
    if (!rollout().enforceHomes || owned.length <= limit) return owned
    const chosen = (await chosenHomes(ctx, accountId))
        .map((row) => row.controllerId)
        .filter((controllerId) => owned.includes(controllerId))
    const homes = new Set([...chosen, ...(await byRegistration(ctx, owned))])
    return [...homes].slice(0, limit)
}

export type Entitlement = {
    plan: Plan
    retention: number
    source: 'plan' | 'trial' | null
    payer: string | null
}

export async function homeEntitlement(
    ctx: QueryCtx,
    controllerId: string
): Promise<Entitlement> {
    let plan: Plan = 'community'
    let payer: string | null = null
    for (const owner of (await homeOwners(ctx, controllerId)).sort()) {
        const ownerPlan = await accountPlan(ctx, owner)
        if (planRank(ownerPlan) <= planRank(plan)) continue
        if (!(await coveredHomes(ctx, owner)).includes(controllerId)) continue
        plan = ownerPlan
        payer = owner
    }
    let source: Entitlement['source'] = payer === null ? null : 'plan'
    if (
        planRank(TRIAL_PLAN) > planRank(plan) &&
        isTrialActive(await trialOf(ctx, controllerId))
    ) {
        plan = TRIAL_PLAN
        source = 'trial'
        payer = null
    }
    return { plan, retention: PLAN_CATALOG[plan].backupsPerHome, source, payer }
}

export async function mayUseRelay(
    ctx: QueryCtx,
    controllerId: string
): Promise<boolean> {
    if (!rollout().enforceRelay) return true
    return (await homeEntitlement(ctx, controllerId)).source !== null
}
