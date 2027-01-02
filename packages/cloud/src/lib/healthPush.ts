import { HOUR, RateLimiter } from '@convex-dev/rate-limiter'
import { v } from 'convex/values'
import { components } from '../functions/_generated/api'
import type { Id } from '../functions/_generated/dataModel'
import type { MutationCtx, QueryCtx } from '../functions/_generated/server'
import { codedError } from './errors'
import { currentEpoch } from './membershipRoutes'
import { homeEntitlement } from './plans'

export const healthAlertValidator = v.union(
    v.literal('health_warning'),
    v.literal('health_critical'),
    v.literal('restarter_exhausted'),
    v.literal('health_recovered')
)

const ATTENTION = {
    title: 'Controller needs attention',
    body: 'Open the System page in Nemu to see what’s wrong.',
}

const RECOVERED = {
    title: 'Controller health recovered',
    body: 'Everything that needed attention is back to normal.',
}

export const HEALTH_NOTIFICATIONS = {
    health_warning: ATTENTION,
    health_critical: ATTENTION,
    restarter_exhausted: ATTENTION,
    health_recovered: RECOVERED,
} as const

export type HealthAlert = keyof typeof HEALTH_NOTIFICATIONS

export function parseHealthAlert(
    body: Record<string, unknown> | null
): HealthAlert | null {
    if (!body || Object.keys(body).length !== 1) return null
    const { alertType } = body
    return typeof alertType === 'string' &&
        Object.hasOwn(HEALTH_NOTIFICATIONS, alertType)
        ? (alertType as HealthAlert)
        : null
}

export const HEALTH_ALERT_LIMIT = {
    kind: 'token bucket',
    rate: 12,
    period: HOUR,
    capacity: 6,
} as const

export const healthAlertRateLimiter = new RateLimiter(components.rateLimiter, {
    healthAlertPerController: HEALTH_ALERT_LIMIT,
})

export function healthPushError(code: 'malformed' | 'forbidden') {
    return codedError(code)
}

async function ownsAccessClient(
    ctx: QueryCtx,
    row: { controllerId: string; accountId: string; accessClientId: string }
): Promise<boolean> {
    const epoch = await currentEpoch(ctx, row.controllerId)
    const routes = await ctx.db
        .query('membershipRoutes')
        .withIndex('by_controller_and_account', (q) =>
            q
                .eq('controllerId', row.controllerId)
                .eq('accountId', row.accountId)
        )
        .collect()
    return routes.some(
        (route) =>
            route.state === 'active' &&
            route.role === 'owner' &&
            route.identityEpoch === epoch &&
            route.accessClientIds.includes(row.accessClientId)
    )
}

export async function healthAlertRecipients(
    ctx: QueryCtx,
    controllerId: string
): Promise<Id<'healthPushTokens'>[]> {
    const { source } = await homeEntitlement(ctx, controllerId)
    if (source === null) return []
    const rows = await ctx.db
        .query('healthPushTokens')
        .withIndex('by_controller_and_access_client', (q) =>
            q.eq('controllerId', controllerId)
        )
        .collect()
    const recipients: Id<'healthPushTokens'>[] = []
    for (const row of rows) {
        if (await ownsAccessClient(ctx, row)) recipients.push(row._id)
    }
    return recipients
}

const MAX_TOKEN_CHARS = 200

export async function registerHealthPush(
    ctx: MutationCtx,
    row: {
        accountId: string
        controllerId: string
        accessClientId: string
        expoPushToken: string
    }
) {
    if (
        row.expoPushToken.length > MAX_TOKEN_CHARS ||
        !/^Expo(nent)?PushToken\[[^[\]]+\]$/.test(row.expoPushToken)
    ) {
        throw healthPushError('malformed')
    }
    if (!(await ownsAccessClient(ctx, row))) throw healthPushError('forbidden')

    const samePhone = await ctx.db
        .query('healthPushTokens')
        .withIndex('by_expo_push_token', (q) =>
            q.eq('expoPushToken', row.expoPushToken)
        )
        .collect()
    for (const other of samePhone) {
        const isReplaced =
            other.accountId !== row.accountId ||
            (other.controllerId === row.controllerId &&
                other.accessClientId !== row.accessClientId)
        if (isReplaced) await ctx.db.delete(other._id)
    }

    const current = await ctx.db
        .query('healthPushTokens')
        .withIndex('by_controller_and_access_client', (q) =>
            q
                .eq('controllerId', row.controllerId)
                .eq('accessClientId', row.accessClientId)
        )
        .unique()
    if (!current) await ctx.db.insert('healthPushTokens', row)
    else if (
        current.expoPushToken !== row.expoPushToken ||
        current.accountId !== row.accountId
    ) {
        await ctx.db.replace(current._id, row)
    }
}

export async function accountHealthPushTokens(
    ctx: QueryCtx,
    accountId: string
) {
    return await ctx.db
        .query('healthPushTokens')
        .withIndex('by_account', (q) => q.eq('accountId', accountId))
        .collect()
}

export async function dropLostHealthPush(
    ctx: MutationCtx,
    controllerId: string,
    accountId: string
) {
    for (const row of await accountHealthPushTokens(ctx, accountId)) {
        if (row.controllerId !== controllerId) continue
        if (!(await ownsAccessClient(ctx, row))) await ctx.db.delete(row._id)
    }
}

export async function forgetAccountHealthPush(
    ctx: MutationCtx,
    accountId: string
) {
    for (const row of await accountHealthPushTokens(ctx, accountId)) {
        await ctx.db.delete(row._id)
    }
}
