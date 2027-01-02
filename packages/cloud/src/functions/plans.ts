import { PLAN_CATALOG } from '@nemu/protocol/plans'
import { v } from 'convex/values'
import { literals } from 'convex-helpers/validators'
import {
    accountBackupBytes,
    homeStorage,
    reevaluateHomesOf,
} from '../lib/cloudBackups'
import {
    authedAction,
    authedMutation,
    authedQuery,
} from '../lib/customFunctions'
import { codedError } from '../lib/errors'
import {
    accountDeletion,
    accountPlan,
    choiceValidator,
    chosenHomes,
    coveredHomes,
    homeEntitlement,
    homeRole,
    homesOwnedBy,
    type PlanStanding,
    planNow,
    planRow,
    planValidator,
    standingFields,
} from '../lib/plans'
import { controllerFor } from '../lib/projections'
import { rollout } from '../lib/rollout'
import { isTrialActive, trialError, trialOf } from '../lib/trials'
import { internal } from './_generated/api'
import type { Doc } from './_generated/dataModel'
import {
    internalMutation,
    internalQuery,
    type MutationCtx,
    type QueryCtx,
} from './_generated/server'
import { startTrial as startHomeTrial } from './trials'

const nullableNumber = v.union(v.number(), v.null())

const accountPlanArgs = {
    accountId: v.string(),
    eventAt: v.number(),
    ...standingFields,
}

type AccountPlanArgs = PlanStanding & { accountId: string; eventAt: number }

async function writeAccountPlan(ctx: MutationCtx, args: AccountPlanArgs) {
    const { accountId, eventAt, endsAt } = args
    if (await accountDeletion(ctx, accountId)) return
    const row = await planRow(ctx, accountId)
    if (row?.eventAt !== undefined && eventAt < row.eventAt) return
    const now = Date.now()
    const next = { ...args, updatedAt: now }
    if (row) {
        await ctx.db.replace(row._id, next)
    } else {
        await ctx.db.insert('accountPlans', next)
    }
    await reevaluateHomesOf(ctx, accountId)
    if (endsAt !== undefined && endsAt > now && endsAt !== row?.endsAt) {
        await ctx.scheduler.runAt(endsAt, internal.plans.expireAccountPlan, {
            accountId,
        })
    }
}

export const setAccountPlan = internalMutation({
    args: accountPlanArgs,
    returns: v.null(),
    handler: async (ctx, args) => {
        await writeAccountPlan(ctx, args)
        return null
    },
})

export const setPlanFromPolar = internalMutation({
    args: accountPlanArgs,
    returns: v.null(),
    handler: async (ctx, args) => {
        const stored = (await planRow(ctx, args.accountId))?.subscription
        if (args.subscription || stored) await writeAccountPlan(ctx, args)
        return null
    },
})

export const expireAccountPlan = internalMutation({
    args: { accountId: v.string() },
    returns: v.null(),
    handler: async (ctx, { accountId }) => {
        const row = await planRow(ctx, accountId)
        if (row?.endsAt === undefined || row.endsAt > Date.now()) return null
        await ctx.db.patch(row._id, {
            plan: row.next?.plan ?? 'community',
            endsAt: undefined,
            next: undefined,
            subscription: row.next && {
                interval: row.next.interval,
                status: 'active',
                periodEnd: row.endsAt,
            },
            updatedAt: Date.now(),
        })
        await reevaluateHomesOf(ctx, accountId)
        return null
    },
})

export const storedPlan = internalQuery({
    args: { accountId: v.string() },
    returns: planValidator,
    handler: async (ctx, { accountId }) => await accountPlan(ctx, accountId),
})

export const accountsWithPlans = internalQuery({
    args: {},
    returns: v.array(
        v.object({
            accountId: v.string(),
            paid: v.boolean(),
            subscribed: v.boolean(),
        })
    ),
    handler: async (ctx) =>
        (await ctx.db.query('accountPlans').collect()).map((row) => ({
            accountId: row.accountId,
            paid: planNow(row) !== 'community',
            subscribed: row.subscription !== undefined,
        })),
})

function subscriptionView(row: Doc<'accountPlans'> | null) {
    if (!row?.subscription) return null
    const { subscription, next, endsAt } = row
    const now = Date.now()
    if (endsAt !== undefined && endsAt <= now) {
        return next
            ? {
                  interval: next.interval,
                  status: 'active' as const,
                  periodEnd: null,
                  ending: false,
                  next: null,
              }
            : null
    }
    return {
        interval: subscription.interval,
        status: subscription.status,
        periodEnd:
            endsAt ??
            (subscription.periodEnd > now ? subscription.periodEnd : null),
        ending: endsAt !== undefined && next === undefined,
        next: next ?? null,
    }
}

export const overview = authedQuery({
    args: {},
    returns: v.object({
        plan: planValidator,
        billingEnabled: v.boolean(),
        trialsEnabled: v.boolean(),
        homeLimit: v.number(),
        subscription: v.union(
            v.object({
                interval: choiceValidator.fields.interval,
                status: literals('active', 'past_due'),
                periodEnd: nullableNumber,
                ending: v.boolean(),
                next: v.union(choiceValidator, v.null()),
            }),
            v.null()
        ),
        usedBytes: v.number(),
        allowedBytes: v.number(),
        homes: v.array(
            v.object({
                controllerId: v.string(),
                name: v.string(),
                covered: v.boolean(),
                chosen: v.boolean(),
            })
        ),
    }),
    handler: async (ctx) => {
        const accountId = ctx.identity.subject
        const row = await planRow(ctx, accountId)
        const plan = planNow(row)
        const covered = new Set(await coveredHomes(ctx, accountId))
        const chosen = new Set(
            (await chosenHomes(ctx, accountId)).map((home) => home.controllerId)
        )
        const homes = []
        for (const controllerId of await homesOwnedBy(ctx, accountId)) {
            const controller = await controllerFor(ctx, controllerId)
            homes.push({
                controllerId,
                name: controller?.name ?? '',
                covered: covered.has(controllerId),
                chosen: chosen.has(controllerId),
            })
        }
        const switches = rollout()
        return {
            plan,
            billingEnabled: switches.billing,
            trialsEnabled: switches.trials,
            homeLimit: PLAN_CATALOG[plan].homes,
            subscription: subscriptionView(row),
            usedBytes: await accountBackupBytes(ctx, accountId),
            allowedBytes: PLAN_CATALOG[plan].accountBytes,
            homes,
        }
    },
})

async function trialView(ctx: QueryCtx, controllerId: string) {
    const trial = await trialOf(ctx, controllerId)
    if (!trial) return { state: 'available' as const, endsAt: null }
    return {
        state: isTrialActive(trial) ? ('active' as const) : ('used' as const),
        endsAt: trial.endsAt,
    }
}

export const home = authedQuery({
    args: { controllerId: v.string() },
    returns: v.object({
        role: v.union(v.literal('owner'), v.literal('member')),
        plan: planValidator,
        source: v.union(v.literal('plan'), v.literal('trial'), v.null()),
        paidByYou: v.boolean(),
        relayAllowed: v.boolean(),
        trial: v.object({
            state: v.union(
                v.literal('available'),
                v.literal('active'),
                v.literal('used')
            ),
            endsAt: nullableNumber,
        }),
        backup: v.union(
            v.object({
                retention: v.number(),
                usedBytes: v.number(),
                allowedBytes: v.number(),
            }),
            v.null()
        ),
    }),
    handler: async (ctx, { controllerId }) => {
        const accountId = ctx.identity.subject
        const role = await homeRole(ctx, controllerId, accountId)
        if (!role) throw codedError('forbidden')
        const entitlement = await homeEntitlement(ctx, controllerId)
        const { plan, retention, source, payer } = entitlement
        return {
            role,
            plan,
            source,
            paidByYou: payer === accountId,
            relayAllowed: source !== null || !rollout().enforceRelay,
            trial: await trialView(ctx, controllerId),
            backup:
                role === 'owner'
                    ? {
                          retention,
                          ...(await homeStorage(
                              ctx,
                              controllerId,
                              entitlement
                          )),
                      }
                    : null,
        }
    },
})

export const chooseHomes = authedMutation({
    args: {
        controllerIds: v.array(v.string()),
        changingTo: v.optional(planValidator),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        const accountId = ctx.identity.subject
        const controllerIds = [...new Set(args.controllerIds)]
        const limit = Math.max(
            PLAN_CATALOG[await accountPlan(ctx, accountId)].homes,
            PLAN_CATALOG[args.changingTo ?? 'community'].homes
        )
        if (controllerIds.length > limit) throw codedError('too_many_homes')
        const owned = await homesOwnedBy(ctx, accountId)
        if (controllerIds.some((id) => !owned.includes(id))) {
            throw codedError('forbidden')
        }
        for (const row of await chosenHomes(ctx, accountId)) {
            await ctx.db.delete(row._id)
        }
        for (const [rank, controllerId] of controllerIds.entries()) {
            await ctx.db.insert('hostedHomes', {
                accountId,
                controllerId,
                rank,
            })
        }
        await reevaluateHomesOf(ctx, accountId)
        return null
    },
})

export const startTrial = authedAction({
    args: { controllerId: v.string() },
    returns: v.object({ endsAt: v.number() }),
    handler: async (ctx, { controllerId }) => {
        const trial = await startHomeTrial(
            ctx,
            ctx.identity.subject,
            controllerId
        )
        if (!isTrialActive(trial)) throw trialError('trial_used')
        return { endsAt: trial.endsAt }
    },
})
