import { isControllerId } from '@nemu/protocol/relay-crypto'
import { v } from 'convex/values'
import { reevaluate } from '../lib/cloudBackups'
import { json, jsonError, readJson } from '../lib/http'
import { isHomeOwner } from '../lib/plans'
import { rollout } from '../lib/rollout'
import { secretsMatch } from '../lib/secrets'
import {
    callTrialPeer,
    isTrialActive,
    keepTrial,
    parseTrial,
    TRIAL_MS,
    TRIAL_SECRET_HEADER,
    type Trial,
    trialError,
    trialOf,
    trialValidator,
} from '../lib/trials'
import { internal } from './_generated/api'
import {
    type ActionCtx,
    httpAction,
    internalAction,
    internalMutation,
    internalQuery,
    type MutationCtx,
} from './_generated/server'

export const heldForOwner = internalQuery({
    args: { accountId: v.string(), controllerId: v.string() },
    returns: v.union(trialValidator, v.null()),
    handler: async (ctx, { accountId, controllerId }) => {
        if (!(await isHomeOwner(ctx, controllerId, accountId))) {
            throw trialError('forbidden')
        }
        const held = await trialOf(ctx, controllerId)
        if (!held && !rollout().trials) throw trialError('trials_off')
        return held
    },
})

async function adoptTrial(ctx: MutationCtx, trial: Trial) {
    await keepTrial(ctx, trial)
    await reevaluate(ctx, trial.controllerId)
    if (isTrialActive(trial)) {
        await ctx.scheduler.runAt(trial.endsAt, internal.trials.expire, {
            controllerId: trial.controllerId,
        })
    }
}

export const expire = internalMutation({
    args: { controllerId: v.string() },
    returns: v.null(),
    handler: async (ctx, { controllerId }) => {
        const trial = await trialOf(ctx, controllerId)
        if (!trial || isTrialActive(trial)) return null
        await keepTrial(ctx, trial)
        await reevaluate(ctx, controllerId)
        return null
    },
})

export const claim = internalMutation({
    args: { controllerId: v.string() },
    returns: trialValidator,
    handler: async (ctx, { controllerId }): Promise<Trial> => {
        const held = await trialOf(ctx, controllerId)
        if (held) return held
        const startedAt = Date.now()
        const trial = { controllerId, startedAt, endsAt: startedAt + TRIAL_MS }
        await adoptTrial(ctx, trial)
        if (process.env.TRIAL_MIRROR_URL) {
            await ctx.scheduler.runAfter(0, internal.trials.mirror, { trial })
        }
        return trial
    },
})

export const record = internalMutation({
    args: { trial: trialValidator },
    returns: v.null(),
    handler: async (ctx, { trial }) => {
        await adoptTrial(ctx, trial)
        return null
    },
})

const MINUTE = 60 * 1000
export const MIRROR_RETRY_MS = [1, 5, 30, 180, 720].map((n) => n * MINUTE)

function logSyncFailure(error: unknown) {
    // biome-ignore lint/suspicious/noConsole: the only trace of a Trial sync that is down or misconfigured
    console.error('Trial sync failed', {
        reason: error instanceof Error ? error.message : 'unknown',
    })
}

export const mirror = internalAction({
    args: { trial: trialValidator, attempt: v.optional(v.number()) },
    returns: v.null(),
    handler: async (ctx, { trial, attempt = 0 }) => {
        const site = process.env.TRIAL_MIRROR_URL
        if (!site) return null
        try {
            await callTrialPeer(site, '/trials/record', trial)
        } catch (error) {
            logSyncFailure(error)
            const delay = MIRROR_RETRY_MS[attempt]
            if (delay !== undefined) {
                await ctx.scheduler.runAfter(delay, internal.trials.mirror, {
                    trial,
                    attempt: attempt + 1,
                })
            }
        }
        return null
    },
})

async function claimFromAuthority(
    site: string,
    controllerId: string
): Promise<Trial> {
    try {
        const trial = parseTrial(
            await callTrialPeer(site, '/trials/claim', { controllerId })
        )
        if (trial?.controllerId !== controllerId) {
            throw new Error('/trials/claim answered without this Trial')
        }
        return trial
    } catch (error) {
        logSyncFailure(error)
        throw trialError('trial_unavailable')
    }
}

export async function startTrial(
    ctx: ActionCtx,
    accountId: string,
    controllerId: string
): Promise<Trial> {
    const held = await ctx.runQuery(internal.trials.heldForOwner, {
        accountId,
        controllerId,
    })
    if (held) return held
    const authority = process.env.TRIAL_AUTHORITY_URL
    if (!authority) {
        return await ctx.runMutation(internal.trials.claim, { controllerId })
    }
    const trial = await claimFromAuthority(authority, controllerId)
    await ctx.runMutation(internal.trials.record, { trial })
    return trial
}

function trialPeerEndpoint(
    role: 'authority' | 'mirror',
    handle: (
        ctx: ActionCtx,
        body: Record<string, unknown>
    ) => Promise<object | null>
) {
    return httpAction(async (ctx, req) => {
        const secret = process.env.TRIAL_SYNC_SECRET
        const hasAuthority = Boolean(process.env.TRIAL_AUTHORITY_URL)
        if (!secret || hasAuthority !== (role === 'mirror')) {
            return jsonError(503, 'not_configured')
        }
        const given = req.headers.get(TRIAL_SECRET_HEADER) ?? ''
        if (!(await secretsMatch(given, secret))) {
            return jsonError(401, 'unauthorized')
        }
        const body = await readJson(req)
        try {
            const answer = body && (await handle(ctx, body))
            return answer ? json(200, answer) : jsonError(400, 'malformed')
        } catch {
            return jsonError(500, 'internal')
        }
    })
}

export const claimHttp = trialPeerEndpoint(
    'authority',
    async (ctx, { controllerId }) =>
        isControllerId(controllerId)
            ? await ctx.runMutation(internal.trials.claim, { controllerId })
            : null
)

export const recordHttp = trialPeerEndpoint('mirror', async (ctx, body) => {
    const trial = parseTrial(body)
    if (!trial) return null
    await ctx.runMutation(internal.trials.record, { trial })
    return { ok: true }
})
