import { v } from 'convex/values'
import { authedMutation, authedQuery } from '../lib/customFunctions'
import { errorCode } from '../lib/errors'
import {
    ANDROID_CHANNEL,
    type ExpoReply,
    MAX_PUSHES_PER_REQUEST,
    readReceipts,
    sendPushes,
} from '../lib/expoPush'
import {
    accountHealthPushTokens,
    HEALTH_NOTIFICATIONS,
    healthAlertRateLimiter,
    healthAlertRecipients,
    healthAlertValidator,
    parseHealthAlert,
    registerHealthPush,
} from '../lib/healthPush'
import { json, jsonError, readJson, withControllerSession } from '../lib/http'
import { controllerFor, projectionError } from '../lib/projections'
import { internal } from './_generated/api'
import {
    httpAction,
    internalAction,
    internalMutation,
    internalQuery,
} from './_generated/server'

const RETRY_AFTER_MS = [30_000, 2 * 60_000, 10 * 60_000]
const RECEIPTS_AFTER_MS = 15 * 60_000

const UNREACHABLE = 'DeviceNotRegistered'

const addresseeValidator = v.object({
    registrationId: v.id('healthPushTokens'),
    expoPushToken: v.string(),
})

export const mine = authedQuery({
    args: {},
    returns: v.array(
        v.object({
            registrationId: v.id('healthPushTokens'),
            controllerId: v.string(),
            accessClientId: v.string(),
        })
    ),
    handler: async (ctx) => {
        const rows = await accountHealthPushTokens(ctx, ctx.identity.subject)
        return rows.map((row) => ({
            registrationId: row._id,
            controllerId: row.controllerId,
            accessClientId: row.accessClientId,
        }))
    },
})

export const register = authedMutation({
    args: {
        controllerId: v.string(),
        accessClientId: v.string(),
        expoPushToken: v.string(),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        await registerHealthPush(ctx, {
            accountId: ctx.identity.subject,
            ...args,
        })
        return null
    },
})

export const unregister = authedMutation({
    args: { controllerId: v.string(), accessClientId: v.string() },
    returns: v.null(),
    handler: async (ctx, args) => {
        for (const row of await accountHealthPushTokens(
            ctx,
            ctx.identity.subject
        )) {
            if (
                row.controllerId === args.controllerId &&
                row.accessClientId === args.accessClientId
            ) {
                await ctx.db.delete(row._id)
            }
        }
        return null
    },
})

export const trigger = internalMutation({
    args: { controllerId: v.string(), alertType: healthAlertValidator },
    returns: v.boolean(),
    handler: async (ctx, { controllerId, alertType }) => {
        if (!(await controllerFor(ctx, controllerId))) {
            throw projectionError('unknown_controller')
        }
        const { ok } = await healthAlertRateLimiter.limit(
            ctx,
            'healthAlertPerController',
            { key: controllerId }
        )
        if (!ok) return false
        const recipients = await healthAlertRecipients(ctx, controllerId)
        for (let at = 0; at < recipients.length; at += MAX_PUSHES_PER_REQUEST) {
            await ctx.scheduler.runAfter(0, internal.healthPush.deliver, {
                registrationIds: recipients.slice(
                    at,
                    at + MAX_PUSHES_PER_REQUEST
                ),
                alertType,
                attempt: 0,
            })
        }
        return true
    },
})

export const healthAlertHttp = httpAction(
    withControllerSession(async (ctx, req, controllerId) => {
        const alertType = parseHealthAlert(await readJson(req))
        if (!alertType) return jsonError(400, 'malformed')
        try {
            const accepted = await ctx.runMutation(
                internal.healthPush.trigger,
                { controllerId, alertType }
            )
            return accepted
                ? json(200, { ok: true })
                : jsonError(429, 'rate_limited')
        } catch (error) {
            return errorCode(error) === 'unknown_controller'
                ? jsonError(404, 'Controller not found')
                : jsonError(500, 'Failed to send the alert')
        }
    })
)

export const addressees = internalQuery({
    args: { registrationIds: v.array(v.id('healthPushTokens')) },
    returns: v.array(addresseeValidator),
    handler: async (ctx, { registrationIds }) => {
        const found = []
        for (const registrationId of registrationIds) {
            const row = await ctx.db.get(registrationId)
            if (row)
                found.push({ registrationId, expoPushToken: row.expoPushToken })
        }
        return found
    },
})

export const forgetUnreachable = internalMutation({
    args: { addressees: v.array(addresseeValidator) },
    returns: v.null(),
    handler: async (ctx, { addressees }) => {
        for (const { registrationId, expoPushToken } of addressees) {
            const row = await ctx.db.get(registrationId)
            if (row?.expoPushToken === expoPushToken) {
                await ctx.db.delete(registrationId)
            }
        }
        return null
    },
})

function retryDelay(
    reply: Exclude<ExpoReply<unknown>, { kind: 'answered' }>,
    attempt: number
): number {
    if (reply.kind === 'refused') {
        throw new Error(`Expo refused the request (${reply.status})`)
    }
    const delay = RETRY_AFTER_MS[attempt]
    if (delay === undefined) throw new Error('Expo stayed unavailable')
    return delay
}

function failOnUnexpected(codes: string[]) {
    if (codes.length > 0) {
        throw new Error(`Expo could not deliver: ${codes.join(', ')}`)
    }
}

export const deliver = internalAction({
    args: {
        registrationIds: v.array(v.id('healthPushTokens')),
        alertType: healthAlertValidator,
        attempt: v.number(),
    },
    returns: v.null(),
    handler: async (ctx, { registrationIds, alertType, attempt }) => {
        const addressees = await ctx.runQuery(internal.healthPush.addressees, {
            registrationIds,
        })
        if (addressees.length === 0) return null

        const reply = await sendPushes(
            addressees.map(({ registrationId, expoPushToken }) => ({
                to: expoPushToken,
                ...HEALTH_NOTIFICATIONS[alertType],
                sound: 'default',
                priority: 'high',
                channelId: ANDROID_CHANNEL,
                data: { registrationId },
            }))
        )
        if (reply.kind !== 'answered') {
            await ctx.scheduler.runAfter(
                retryDelay(reply, attempt),
                internal.healthPush.deliver,
                { registrationIds, alertType, attempt: attempt + 1 }
            )
            return null
        }

        const unreachable = []
        const unexpected = []
        const sent = []
        for (const [index, addressee] of addressees.entries()) {
            const answer = reply.answers[index]
            if (answer?.status === 'ok') {
                if (answer.id) sent.push({ ticketId: answer.id, addressee })
            } else if (answer?.code === UNREACHABLE) {
                unreachable.push(addressee)
            } else {
                unexpected.push(answer?.code ?? 'unanswered')
            }
        }
        if (unreachable.length > 0) {
            await ctx.runMutation(internal.healthPush.forgetUnreachable, {
                addressees: unreachable,
            })
        }
        if (sent.length > 0) {
            await ctx.scheduler.runAfter(
                RECEIPTS_AFTER_MS,
                internal.healthPush.checkReceipts,
                { sent, attempt: 0 }
            )
        }
        failOnUnexpected(unexpected)
        return null
    },
})

export const checkReceipts = internalAction({
    args: {
        sent: v.array(
            v.object({ ticketId: v.string(), addressee: addresseeValidator })
        ),
        attempt: v.number(),
    },
    returns: v.null(),
    handler: async (ctx, { sent, attempt }) => {
        const reply = await readReceipts(sent.map(({ ticketId }) => ticketId))
        if (reply.kind !== 'answered') {
            await ctx.scheduler.runAfter(
                retryDelay(reply, attempt),
                internal.healthPush.checkReceipts,
                { sent, attempt: attempt + 1 }
            )
            return null
        }
        const unreachable = []
        const unexpected = []
        for (const { ticketId, addressee } of sent) {
            const receipt = reply.answers.get(ticketId)
            if (receipt?.status !== 'error') continue
            if (receipt.code === UNREACHABLE) unreachable.push(addressee)
            else unexpected.push(receipt.code)
        }
        if (unreachable.length > 0) {
            await ctx.runMutation(internal.healthPush.forgetUnreachable, {
                addressees: unreachable,
            })
        }
        failOnUnexpected(unexpected)
        return null
    },
})
