import { v } from 'convex/values'
import { sessionControllerId } from '../lib/auth'
import {
    checkRegistrationSignature,
    checkSessionSignature,
    consumeChallenge,
    controllerAuthError,
    controllerAuthErrorStatus,
    decodePublicKey,
    errorCode,
    isControllerId,
    isControllerName,
    isLanIpField,
    newNonce,
    storeChallenge,
} from '../lib/controllerChallenge'
import { authedQuery } from '../lib/customFunctions'
import { isRfc1918Ipv4, lanHostnameFor } from '../lib/lanHostname'
import { currentEpoch } from '../lib/membershipRoutes'
import { internal } from './_generated/api'
import {
    type ActionCtx,
    httpAction,
    internalMutation,
    internalQuery,
    query,
} from './_generated/server'

function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    })
}

function jsonError(status: number, error: string): Response {
    return json(status, { error })
}

/** Maps a refusal to its status and code; anything else is a 500. */
function refusal(error: unknown, fallback: string): Response {
    const code = errorCode(error)
    const status = code === null ? null : controllerAuthErrorStatus(code)
    if (code !== null && status !== null) return jsonError(status, code)
    return jsonError(500, fallback)
}

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
    try {
        const body: unknown = await req.json()
        return typeof body === 'object' && body !== null && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : null
    } catch {
        return null
    }
}

const controllerPublicValidator = v.object({
    controllerId: v.string(),
    name: v.string(),
    publicKey: v.string(),
    registeredAt: v.number(),
    lanHostname: v.optional(v.string()),
})

export const issueChallenge = internalMutation({
    args: { controllerId: v.string(), nonce: v.string() },
    returns: v.number(),
    handler: async (ctx, args) => {
        return await storeChallenge(ctx, args.controllerId, args.nonce)
    },
})

/**
 * Registers a Controller, or updates the name and LAN address of one already
 * registered. The first registration of a Controller ID binds it to the key
 * that signed it; a registration with any other key is refused.
 */
export const registerController = internalMutation({
    args: {
        controllerId: v.string(),
        publicKey: v.string(),
        name: v.string(),
        lanIp: v.optional(v.string()),
        nonce: v.string(),
        signature: v.string(),
    },
    returns: v.object({
        shouldIssue: v.boolean(),
        lanHostname: v.optional(v.string()),
    }),
    handler: async (ctx, args) => {
        const nonce = await consumeChallenge(ctx, args.controllerId, args.nonce)
        const publicKey = decodePublicKey(args.publicKey)
        if (publicKey === null) throw controllerAuthError('malformed')

        const existing = await ctx.db
            .query('controllers')
            .withIndex('by_controller_id', (q) =>
                q.eq('controllerId', args.controllerId)
            )
            .unique()
        if (existing && existing.publicKey !== args.publicKey) {
            throw controllerAuthError('key_mismatch')
        }
        checkRegistrationSignature({
            controllerId: args.controllerId,
            publicKey,
            name: args.name,
            lanIp: args.lanIp ?? '',
            nonce,
            signature: args.signature,
        })

        const lanIp =
            args.lanIp && isRfc1918Ipv4(args.lanIp) ? args.lanIp : undefined
        const lanHostname = lanIp
            ? lanHostnameFor(args.controllerId)
            : undefined

        if (existing) {
            await ctx.db.patch(existing._id, {
                name: args.name,
                ...(lanIp ? { lanIp, lanHostname } : {}),
            })
            return {
                shouldIssue: Boolean(lanIp),
                lanHostname: lanHostname ?? existing.lanHostname,
            }
        }

        await ctx.db.insert('controllers', {
            controllerId: args.controllerId,
            publicKey: args.publicKey,
            name: args.name,
            registeredAt: Date.now(),
            lanIp,
            lanHostname,
        })
        return {
            shouldIssue: Boolean(lanIp),
            lanHostname,
        }
    },
})

/** Spends the nonce and checks the signature by the registered key. */
export const acceptSessionChallenge = internalMutation({
    args: {
        controllerId: v.string(),
        nonce: v.string(),
        signature: v.string(),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        const nonce = await consumeChallenge(ctx, args.controllerId, args.nonce)
        const controller = await ctx.db
            .query('controllers')
            .withIndex('by_controller_id', (q) =>
                q.eq('controllerId', args.controllerId)
            )
            .unique()
        if (!controller) throw controllerAuthError('unknown_controller')
        checkSessionSignature({
            controllerId: args.controllerId,
            registeredKey: controller.publicKey,
            nonce,
            signature: args.signature,
        })
        return null
    },
})

/** Drops nonces nobody spent. */
export const cleanupChallenges = internalMutation({
    args: {},
    returns: v.number(),
    handler: async (ctx) => {
        const expired = await ctx.db
            .query('controllerChallenges')
            .withIndex('by_expires_at', (q) => q.lt('expiresAt', Date.now()))
            .take(500)
        for (const row of expired) {
            await ctx.db.delete(row._id)
        }
        return expired.length
    },
})

export const saveTlsMaterial = internalMutation({
    args: {
        controllerId: v.string(),
        certPem: v.string(),
        keyPem: v.string(),
        expiresAt: v.number(),
        lanHostname: v.string(),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        const existing = await ctx.db
            .query('controllers')
            .withIndex('by_controller_id', (q) =>
                q.eq('controllerId', args.controllerId)
            )
            .unique()
        if (!existing) {
            throw new Error('Controller not found')
        }
        await ctx.db.patch(existing._id, {
            tlsCertPem: args.certPem,
            tlsKeyPem: args.keyPem,
            tlsExpiresAt: args.expiresAt,
            lanHostname: args.lanHostname,
        })
        return null
    },
})

export const getForIssue = internalQuery({
    args: { controllerId: v.string() },
    returns: v.union(
        v.object({
            controllerId: v.string(),
            lanIp: v.optional(v.string()),
            lanHostname: v.optional(v.string()),
            tlsCertPem: v.optional(v.string()),
            tlsExpiresAt: v.optional(v.number()),
        }),
        v.null()
    ),
    handler: async (ctx, args) => {
        const controller = await ctx.db
            .query('controllers')
            .withIndex('by_controller_id', (q) =>
                q.eq('controllerId', args.controllerId)
            )
            .unique()
        if (!controller) return null
        return {
            controllerId: controller.controllerId,
            lanIp: controller.lanIp,
            lanHostname: controller.lanHostname,
            tlsCertPem: controller.tlsCertPem,
            tlsExpiresAt: controller.tlsExpiresAt,
        }
    },
})

export const getTlsBundle = internalQuery({
    args: { controllerId: v.string() },
    returns: v.union(
        v.object({
            hostname: v.string(),
            certPem: v.string(),
            keyPem: v.string(),
            expiresAt: v.number(),
        }),
        v.null()
    ),
    handler: async (ctx, args) => {
        const controller = await ctx.db
            .query('controllers')
            .withIndex('by_controller_id', (q) =>
                q.eq('controllerId', args.controllerId)
            )
            .unique()
        if (
            !controller?.tlsCertPem ||
            !controller.tlsKeyPem ||
            !controller.lanHostname ||
            controller.tlsExpiresAt === undefined
        ) {
            return null
        }
        return {
            hostname: controller.lanHostname,
            certPem: controller.tlsCertPem,
            keyPem: controller.tlsKeyPem,
            expiresAt: controller.tlsExpiresAt,
        }
    },
})

export const listNeedingRenewal = internalQuery({
    args: { now: v.number(), withinMs: v.number() },
    returns: v.array(v.string()),
    handler: async (ctx, _args) => {
        const controllers = await ctx.db.query('controllers').take(200)
        const ids: string[] = []
        for (const controller of controllers) {
            if (!controller.lanIp) continue
            // issueForController no-ops trusted certs that are not due.
            ids.push(controller.controllerId)
        }
        return ids
    },
})

export const getAcmeAccount = internalQuery({
    args: { directoryUrl: v.string() },
    returns: v.union(v.string(), v.null()),
    handler: async (ctx, args) => {
        const row = await ctx.db
            .query('acmeAccounts')
            .withIndex('by_directory', (q) =>
                q.eq('directoryUrl', args.directoryUrl)
            )
            .unique()
        return row?.accountKeyPem ?? null
    },
})

export const upsertAcmeAccount = internalMutation({
    args: { directoryUrl: v.string(), accountKeyPem: v.string() },
    returns: v.null(),
    handler: async (ctx, args) => {
        const existing = await ctx.db
            .query('acmeAccounts')
            .withIndex('by_directory', (q) =>
                q.eq('directoryUrl', args.directoryUrl)
            )
            .unique()
        if (existing) {
            await ctx.db.patch(existing._id, {
                accountKeyPem: args.accountKeyPem,
            })
            return null
        }
        await ctx.db.insert('acmeAccounts', {
            directoryUrl: args.directoryUrl,
            accountKeyPem: args.accountKeyPem,
        })
        return null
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
            lanHostname: v.optional(v.string()),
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
                    lanHostname: controller.lanHostname,
                })
            }
        }
        return results
    },
})

export const getByControllerId = query({
    args: { controllerId: v.string() },
    returns: v.union(controllerPublicValidator, v.null()),
    handler: async (ctx, args) => {
        const controller = await ctx.db
            .query('controllers')
            .withIndex('by_controller_id', (q) =>
                q.eq('controllerId', args.controllerId)
            )
            .unique()
        if (!controller) return null
        return {
            controllerId: controller.controllerId,
            name: controller.name,
            publicKey: controller.publicKey,
            registeredAt: controller.registeredAt,
            lanHostname: controller.lanHostname,
        }
    },
})

/** Body: `{ controllerId }`. 200 `{ nonce, expiresAt }`. */
export const challengeHttp = httpAction(async (ctx, req) => {
    const body = await readJson(req)
    if (!body || !isControllerId(body.controllerId)) {
        return jsonError(400, 'malformed')
    }
    const nonce = newNonce()
    try {
        const expiresAt = await ctx.runMutation(
            internal.controllers.issueChallenge,
            { controllerId: body.controllerId, nonce }
        )
        return json(200, { nonce, expiresAt })
    } catch (error) {
        return refusal(error, 'Failed to issue a challenge')
    }
})

async function mintSession(
    ctx: ActionCtx,
    controllerId: string
): Promise<{ token: string; expiresAt: number }> {
    return await ctx.runAction(
        internal.controllerJwtActions.mintControllerSession,
        { controllerId }
    )
}

/**
 * Body: `{ controllerId, publicKey, name, lanIp?, nonce, signature }`, the
 * signature by `publicKey` over the registration and a nonce from
 * `/controllers/challenge`. 200 `{ ok, lanHostname?, token, expiresAt }`.
 */
export const registerHttp = httpAction(async (ctx, req) => {
    const body = await readJson(req)
    if (
        !body ||
        !isControllerId(body.controllerId) ||
        typeof body.publicKey !== 'string' ||
        !isControllerName(body.name) ||
        !isLanIpField(body.lanIp) ||
        typeof body.nonce !== 'string' ||
        typeof body.signature !== 'string'
    ) {
        return jsonError(400, 'malformed')
    }
    const controllerId = body.controllerId

    let result: { shouldIssue: boolean; lanHostname?: string }
    try {
        result = await ctx.runMutation(
            internal.controllers.registerController,
            {
                controllerId,
                publicKey: body.publicKey,
                name: body.name,
                lanIp: body.lanIp,
                nonce: body.nonce,
                signature: body.signature,
            }
        )
    } catch (error) {
        return refusal(error, 'Failed to register')
    }

    if (result.shouldIssue) {
        await ctx.scheduler.runAfter(
            0,
            internal.acmeActions.issueForController,
            { controllerId }
        )
    }

    try {
        const session = await mintSession(ctx, controllerId)
        return json(200, {
            ok: true,
            lanHostname: result.lanHostname,
            token: session.token,
            expiresAt: session.expiresAt,
        })
    } catch {
        return jsonError(500, 'Failed to mint a session')
    }
})

/**
 * Body: `{ controllerId, nonce, signature }`, the signature by the
 * registered key over a nonce from `/controllers/challenge`.
 * 200 `{ token, expiresAt }`.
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
    try {
        await ctx.runMutation(internal.controllers.acceptSessionChallenge, {
            controllerId: body.controllerId,
            nonce: body.nonce,
            signature: body.signature,
        })
    } catch (error) {
        return refusal(error, 'Failed to check the challenge')
    }
    try {
        return json(200, await mintSession(ctx, body.controllerId))
    } catch {
        return jsonError(500, 'Failed to mint a session')
    }
})

/** Needs a Controller session; serves that Controller's TLS material. */
export const getTlsHttp = httpAction(async (ctx) => {
    const controllerId = await sessionControllerId(ctx)
    if (!controllerId) return jsonError(401, 'unauthorized')

    const bundle = await ctx.runQuery(internal.controllers.getTlsBundle, {
        controllerId,
    })
    if (!bundle) return jsonError(404, 'TLS material not ready')
    return json(200, bundle)
})
