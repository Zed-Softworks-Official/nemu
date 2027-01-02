import { TRIAL_DAYS } from '@nemu/protocol/plans'
import { isControllerId } from '@nemu/protocol/relay-crypto'
import { type Infer, v } from 'convex/values'
import type { MutationCtx, QueryCtx } from '../functions/_generated/server'
import { codedError } from './errors'
import { isCount, isRecord } from './values'

export const TRIAL_MS = TRIAL_DAYS * 24 * 60 * 60 * 1000

export const TRIAL_SECRET_HEADER = 'X-Nemu-Trial-Secret'

export type TrialErrorCode =
    | 'forbidden'
    | 'trial_used'
    | 'trials_off'
    | 'trial_unavailable'

export function trialError(code: TrialErrorCode) {
    return codedError(code)
}

export const trialValidator = v.object({
    controllerId: v.string(),
    startedAt: v.number(),
    endsAt: v.number(),
})

export type Trial = Infer<typeof trialValidator>

export function parseTrial(value: unknown): Trial | null {
    if (!isRecord(value)) return null
    const { controllerId, startedAt, endsAt } = value
    return isControllerId(controllerId) &&
        isCount(startedAt) &&
        isCount(endsAt) &&
        endsAt > startedAt
        ? { controllerId, startedAt, endsAt }
        : null
}

async function trialRow(ctx: QueryCtx, controllerId: string) {
    return await ctx.db
        .query('trials')
        .withIndex('by_controller', (q) => q.eq('controllerId', controllerId))
        .unique()
}

export async function trialOf(
    ctx: QueryCtx,
    controllerId: string
): Promise<Trial | null> {
    const row = await trialRow(ctx, controllerId)
    return (
        row && {
            controllerId,
            startedAt: row.startedAt,
            endsAt: row.endsAt,
        }
    )
}

export const isTrialActive = (trial: Trial | null): boolean =>
    trial !== null && Date.now() < trial.endsAt

export async function keepTrial(ctx: MutationCtx, trial: Trial) {
    const row = await trialRow(ctx, trial.controllerId)
    if (row) await ctx.db.replace(row._id, trial)
    else await ctx.db.insert('trials', trial)
}

export async function callTrialPeer(
    site: string,
    path: '/trials/claim' | '/trials/record',
    body: object
): Promise<unknown> {
    const secret = process.env.TRIAL_SYNC_SECRET
    if (!secret) throw new Error('TRIAL_SYNC_SECRET is not set')
    const response = await fetch(new URL(path, site), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            [TRIAL_SECRET_HEADER]: secret,
        },
        body: JSON.stringify(body),
    })
    if (!response.ok) {
        throw new Error(`${path} answered ${response.status}`)
    }
    return await response.json()
}
