import { isControllerId } from '@nemu/protocol/relay-crypto'
import { v } from 'convex/values'
import {
    checkControllerIdIsDerivedFrom,
    checkNonce,
    checkRegistrationSignature,
    checkSessionSignature,
    controllerAuthError,
    controllerAuthErrorStatus,
    decodePublicKey,
    isControllerName,
    issueNonce,
    nonceBytes,
    spendNonce,
} from '../lib/controllerChallenge'
import { authedQuery } from '../lib/customFunctions'
import { deleteControllerRows } from '../lib/deregister'
import { errorCode } from '../lib/errors'
import { json, jsonError, readJson, withControllerSession } from '../lib/http'
import {
    isRetiredEpoch,
    parseIdentityEpoch,
    retiredEpochError,
} from '../lib/identityEpoch'
import { currentEpoch } from '../lib/membershipRoutes'
import { controllerFor } from '../lib/projections'
import { internal } from './_generated/api'
import {
    type ActionCtx,
    httpAction,
    internalMutation,
    internalQuery,
} from './_generated/server'

/** Maps a refusal to its status and code; anything else is a 500. */
function refusal(error: unknown, fallback: string): Response {
    const code = errorCode(error)
    const status = code === null ? null : controllerAuthErrorStatus(code)
    if (code !== null && status !== null) return jsonError(status, code)
    return jsonError(500, fallback)
}

/** Marks a checked nonce used; false when it already was. */
export const spendChallenge = internalMutation({
    args: {
        controllerId: v.string(),
        nonce: v.string(),
        expiresAt: v.number(),
    },
    returns: v.boolean(),
    handler: async (ctx, args) => {
        return await spendNonce(
            ctx,
            args.controllerId,
            args.nonce,
            args.expiresAt
        )
    },
})

/**
 * Registers a Controller, or updates the name of one already registered.
 * Only the key a Controller ID was derived from can register it. The HTTP
 * route has checked and spent the nonce.
 */
export const registerController = internalMutation({
    args: {
        controllerId: v.string(),
        publicKey: v.string(),
        name: v.string(),
        nonce: v.string(),
        signature: v.string(),
        identityEpoch: v.number(),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        const publicKey = decodePublicKey(args.publicKey)
        if (publicKey === null) throw controllerAuthError('malformed')
        // The signature first, so only the key's holder learns whether the
        // Controller ID is bound to another key.
        checkRegistrationSignature({
            controllerId: args.controllerId,
            publicKey,
            name: args.name,
            nonce: nonceBytes(args.nonce),
            signature: args.signature,
        })
        checkControllerIdIsDerivedFrom(args.controllerId, publicKey)

        const existing = await controllerFor(ctx, args.controllerId)
        if (existing && existing.publicKey !== args.publicKey) {
            throw controllerAuthError('key_mismatch')
        }
        if (await isRetiredEpoch(ctx, args.controllerId, args.identityEpoch)) {
            throw retiredEpochError()
        }

        if (existing) {
            await ctx.db.patch(existing._id, { name: args.name })
            return null
        }

        await ctx.db.insert('controllers', {
            controllerId: args.controllerId,
            publicKey: args.publicKey,
            name: args.name,
            registeredAt: Date.now(),
        })
        return null
    },
})

/**
 * Checks the signature by the registered key over a spent nonce, and that
 * the instance asking is not one a restore retired.
 */
export const acceptSessionChallenge = internalMutation({
    args: {
        controllerId: v.string(),
        nonce: v.string(),
        signature: v.string(),
        identityEpoch: v.number(),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        const controller = await controllerFor(ctx, args.controllerId)
        if (!controller) throw controllerAuthError('unknown_controller')
        checkSessionSignature({
            controllerId: args.controllerId,
            registeredKey: controller.publicKey,
            nonce: nonceBytes(args.nonce),
            signature: args.signature,
        })
        if (await isRetiredEpoch(ctx, args.controllerId, args.identityEpoch)) {
            throw retiredEpochError()
        }
        return null
    },
})

/** Whether a Controller session's instance is one a restore retired. */
export const isRetired = internalQuery({
    args: {
        controllerId: v.string(),
        identityEpoch: v.number(),
    },
    returns: v.boolean(),
    handler: async (ctx, args) =>
        await isRetiredEpoch(ctx, args.controllerId, args.identityEpoch),
})

const CHALLENGE_CLEANUP_BATCH = 500

const DEREGISTER_BATCH = 500

/**
 * Deletes a batch of the Controller's rows. Returns how many it deleted;
 * fewer than a full batch means none are left.
 */
export const deregisterBatch = internalMutation({
    args: { controllerId: v.string() },
    returns: v.number(),
    handler: async (ctx, args) =>
        await deleteControllerRows(ctx, args.controllerId, DEREGISTER_BATCH),
})

/**
 * Forgets used nonces once they have expired, when nobody could use them
 * anyway. Reschedules itself while a full batch remains.
 */
export const cleanupChallenges = internalMutation({
    args: {},
    returns: v.number(),
    handler: async (ctx) => {
        const expired = await ctx.db
            .query('spentControllerChallenges')
            .withIndex('by_expires_at', (q) => q.lt('expiresAt', Date.now()))
            .take(CHALLENGE_CLEANUP_BATCH)
        for (const row of expired) {
            await ctx.db.delete(row._id)
        }
        if (expired.length === CHALLENGE_CLEANUP_BATCH) {
            await ctx.scheduler.runAfter(
                0,
                internal.controllers.cleanupChallenges,
                {}
            )
        }
        return expired.length
    },
})

export const listMine = authedQuery({
    args: {},
    returns: v.array(
        v.object({
            controllerId: v.string(),
            name: v.string(),
            publicKey: v.string(),
            registeredAt: v.number(),
            pairedAt: v.number(),
        })
    ),
    // An Account's Homes are the ones whose Controller last said it holds
    // an active Membership there (NEM-135): Convex keeps no record of its
    // own, so nothing here can add a Home.
    handler: async (ctx) => {
        const routes = await ctx.db
            .query('membershipRoutes')
            .withIndex('by_account', (q) =>
                q.eq('accountId', ctx.identity.subject)
            )
            .take(100)

        const results = []
        for (const route of routes) {
            if (route.state !== 'active') continue
            // A row under a random ID from before ADR-0041 waits for
            // `deleteOldFormatControllerIds`.
            if (!isControllerId(route.controllerId)) continue
            const epoch = await currentEpoch(ctx, route.controllerId)
            if (route.identityEpoch !== epoch) continue
            const controller = await ctx.db
                .query('controllers')
                .withIndex('by_controller_id', (q) =>
                    q.eq('controllerId', route.controllerId)
                )
                .unique()
            if (controller) {
                results.push({
                    controllerId: controller.controllerId,
                    name: controller.name,
                    publicKey: controller.publicKey,
                    registeredAt: controller.registeredAt,
                    pairedAt: route._creationTime,
                })
            }
        }
        return results
    },
})

/** Body: `{ controllerId }`. 200 `{ nonce, expiresAt }`. Stores nothing. */
export const challengeHttp = httpAction(async (_ctx, req) => {
    const body = await readJson(req)
    if (!body || !isControllerId(body.controllerId)) {
        return jsonError(400, 'malformed')
    }
    try {
        return json(200, await issueNonce(body.controllerId))
    } catch {
        return jsonError(503, 'Challenges are not configured')
    }
})

/**
 * Checks a nonce and marks it used, in its own transaction, so it is spent
 * even when the signature that comes with it fails. Null when accepted.
 */
async function spendBodyNonce(
    ctx: ActionCtx,
    controllerId: string,
    nonce: string
): Promise<Response | null> {
    try {
        const expiresAt = await checkNonce(controllerId, nonce)
        const fresh = await ctx.runMutation(
            internal.controllers.spendChallenge,
            { controllerId, nonce, expiresAt }
        )
        return fresh ? null : jsonError(401, 'bad_challenge')
    } catch (error) {
        return refusal(error, 'Failed to check the challenge')
    }
}

async function mintSession(
    ctx: ActionCtx,
    controllerId: string,
    identityEpoch: number
): Promise<{ token: string; expiresAt: number }> {
    return await ctx.runAction(
        internal.controllerJwtActions.mintControllerSession,
        { controllerId, identityEpoch }
    )
}

/**
 * Body: `{ controllerId, publicKey, name, nonce, signature, identityEpoch? }`,
 * the signature by `publicKey` over the version 2 registration and a nonce
 * from `/controllers/challenge`, and the identity epoch the instance runs at
 * (1 when absent). 200 `{ ok, token, expiresAt }`; 409 `retired_epoch` for
 * an instance a restore retired.
 */
export const registerHttp = httpAction(async (ctx, req) => {
    const body = await readJson(req)
    if (
        !body ||
        !isControllerId(body.controllerId) ||
        typeof body.publicKey !== 'string' ||
        !isControllerName(body.name) ||
        typeof body.nonce !== 'string' ||
        typeof body.signature !== 'string'
    ) {
        return jsonError(400, 'malformed')
    }
    const identityEpoch = parseIdentityEpoch(body.identityEpoch)
    if (identityEpoch === null) return jsonError(400, 'malformed')
    const controllerId = body.controllerId
    const spent = await spendBodyNonce(ctx, controllerId, body.nonce)
    if (spent) return spent

    try {
        await ctx.runMutation(internal.controllers.registerController, {
            controllerId,
            publicKey: body.publicKey,
            name: body.name,
            nonce: body.nonce,
            signature: body.signature,
            identityEpoch,
        })
    } catch (error) {
        return refusal(error, 'Failed to register')
    }

    try {
        const session = await mintSession(ctx, controllerId, identityEpoch)
        return json(200, {
            ok: true,
            token: session.token,
            expiresAt: session.expiresAt,
        })
    } catch {
        return jsonError(500, 'Failed to mint a session')
    }
})

/**
 * Body: `{ controllerId, nonce, signature, identityEpoch? }`, the signature
 * by the registered key over a nonce from `/controllers/challenge`, and the
 * identity epoch the instance runs at (1 when absent). 200
 * `{ token, expiresAt }`; 409 `retired_epoch` for an instance a restore
 * retired.
 */
export const sessionHttp = httpAction(async (ctx, req) => {
    const body = await readJson(req)
    if (
        !body ||
        !isControllerId(body.controllerId) ||
        typeof body.nonce !== 'string' ||
        typeof body.signature !== 'string'
    ) {
        return jsonError(400, 'malformed')
    }
    const identityEpoch = parseIdentityEpoch(body.identityEpoch)
    if (identityEpoch === null) return jsonError(400, 'malformed')
    const spent = await spendBodyNonce(ctx, body.controllerId, body.nonce)
    if (spent) return spent
    try {
        await ctx.runMutation(internal.controllers.acceptSessionChallenge, {
            controllerId: body.controllerId,
            nonce: body.nonce,
            signature: body.signature,
            identityEpoch,
        })
    } catch (error) {
        return refusal(error, 'Failed to check the challenge')
    }
    try {
        return json(
            200,
            await mintSession(ctx, body.controllerId, identityEpoch)
        )
    } catch {
        return jsonError(500, 'Failed to mint a session')
    }
})

/**
 * Needs a Controller session; no body. Deletes every row the Controller
 * has in this deployment (ADR-0045) and touches no other Controller's.
 * 200 `{ ok: true }`, also when nothing was left to delete.
 */
export const deregisterHttp = httpAction(
    withControllerSession(async (ctx, _req, controllerId) => {
        try {
            let deleted: number
            do {
                deleted = await ctx.runMutation(
                    internal.controllers.deregisterBatch,
                    { controllerId }
                )
            } while (deleted === DEREGISTER_BATCH)
            return json(200, { ok: true })
        } catch {
            return jsonError(500, 'Failed to deregister')
        }
    })
)
