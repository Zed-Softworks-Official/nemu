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
    isLanIpField,
    issueNonce,
    nonceBytes,
    spendNonce,
} from '../lib/controllerChallenge'
import { leafFingerprint } from '../lib/csr'
import { authedQuery } from '../lib/customFunctions'
import { errorCode } from '../lib/errors'
import { json, jsonError, readJson, withControllerSession } from '../lib/http'
import { isRfc1918Ipv4, lanHostnameFor } from '../lib/lanHostname'
import { currentEpoch } from '../lib/membershipRoutes'
import { controllerFor } from '../lib/projections'
import { internal } from './_generated/api'
import {
    type ActionCtx,
    httpAction,
    internalMutation,
    internalQuery,
    query,
} from './_generated/server'

/** Maps a refusal to its status and code; anything else is a 500. */
function refusal(error: unknown, fallback: string): Response {
    const code = errorCode(error)
    const status = code === null ? null : controllerAuthErrorStatus(code)
    if (code !== null && status !== null) return jsonError(status, code)
    return jsonError(500, fallback)
}

const controllerPublicValidator = v.object({
    controllerId: v.string(),
    name: v.string(),
    publicKey: v.string(),
    registeredAt: v.number(),
    lanHostname: v.optional(v.string()),
})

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
 * Registers a Controller, or updates the name and LAN address of one already
 * registered. Only the key a Controller ID was derived from can register it. The HTTP
 * route has checked and spent the nonce.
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
        const publicKey = decodePublicKey(args.publicKey)
        if (publicKey === null) throw controllerAuthError('malformed')
        // The signature first, so only the key's holder learns whether the
        // Controller ID is bound to another key.
        checkRegistrationSignature({
            controllerId: args.controllerId,
            publicKey,
            name: args.name,
            lanIp: args.lanIp ?? '',
            nonce: nonceBytes(args.nonce),
            signature: args.signature,
        })
        checkControllerIdIsDerivedFrom(args.controllerId, publicKey)

        const existing = await controllerFor(ctx, args.controllerId)
        if (existing && existing.publicKey !== args.publicKey) {
            throw controllerAuthError('key_mismatch')
        }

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

/** Checks the signature by the registered key over a spent nonce. */
export const acceptSessionChallenge = internalMutation({
    args: {
        controllerId: v.string(),
        nonce: v.string(),
        signature: v.string(),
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
        return null
    },
})

const CHALLENGE_CLEANUP_BATCH = 500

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

/**
 * Keeps a CSR the HTTP route has checked, for `issueForController` to order.
 * A newer CSR replaces one still waiting.
 */
export const saveCsr = internalMutation({
    args: { controllerId: v.string(), csrPem: v.string() },
    returns: v.null(),
    handler: async (ctx, args) => {
        const controller = await controllerFor(ctx, args.controllerId)
        if (!controller) throw new Error('Controller not found')
        await ctx.db.patch(controller._id, { tlsCsrPem: args.csrPem })
        return null
    },
})

/**
 * Stores a certificate ordered for the Controller's CSR. A certificate whose
 * key Convex made is kept for revocation and its key deleted.
 */
export const saveIssuedCertificate = internalMutation({
    args: {
        controllerId: v.string(),
        /** The CSR the certificate was ordered for. */
        csrPem: v.string(),
        certPem: v.string(),
        expiresAt: v.number(),
        lanHostname: v.string(),
    },
    returns: v.null(),
    handler: async (ctx, args) => {
        const controller = await controllerFor(ctx, args.controllerId)
        if (!controller) throw new Error('Controller not found')
        const newerCsr =
            controller.tlsCsrPem !== undefined &&
            controller.tlsCsrPem !== args.csrPem
        const legacy =
            controller.tlsKeyPem !== undefined
                ? controller.tlsCertPem
                : controller.legacyTlsCertPem
        await ctx.db.patch(controller._id, {
            tlsCertPem: args.certPem,
            tlsExpiresAt: args.expiresAt,
            lanHostname: args.lanHostname,
            // A newer CSR that arrived during the order still waits.
            tlsCsrPem: newerCsr ? controller.tlsCsrPem : undefined,
            tlsOrderStartedAt: undefined,
            tlsKeyPem: undefined,
            legacyTlsCertPem: legacy,
        })
        if (newerCsr) {
            // Its own order was refused while this one ran; start it now.
            await ctx.scheduler.runAfter(
                0,
                internal.acmeActions.issueForController,
                { controllerId: args.controllerId }
            )
        }
        return null
    },
})

/** An order this old is presumed dead and may be started again. */
const ORDER_TIMEOUT_MS = 15 * 60 * 1000

/**
 * Claims the order for the waiting CSR. False when there is none, it is not
 * `csrPem`, or another order for it is still running.
 */
export const beginOrder = internalMutation({
    args: { controllerId: v.string(), csrPem: v.string() },
    returns: v.boolean(),
    handler: async (ctx, args) => {
        const controller = await controllerFor(ctx, args.controllerId)
        if (!controller || controller.tlsCsrPem !== args.csrPem) return false
        const now = Date.now()
        if (
            controller.tlsOrderStartedAt !== undefined &&
            controller.tlsOrderStartedAt > now - ORDER_TIMEOUT_MS
        ) {
            return false
        }
        await ctx.db.patch(controller._id, { tlsOrderStartedAt: now })
        return true
    },
})

/** Releases the order claim after an order failed, so it can run again. */
export const endOrder = internalMutation({
    args: { controllerId: v.string() },
    returns: v.null(),
    handler: async (ctx, args) => {
        const controller = await controllerFor(ctx, args.controllerId)
        if (controller) {
            await ctx.db.patch(controller._id, { tlsOrderStartedAt: undefined })
        }
        return null
    },
})

export const getLegacyCertificate = internalQuery({
    args: { controllerId: v.string() },
    returns: v.union(v.string(), v.null()),
    handler: async (ctx, args) => {
        return (
            (await controllerFor(ctx, args.controllerId))?.legacyTlsCertPem ??
            null
        )
    },
})

export const clearLegacyCertificate = internalMutation({
    args: { controllerId: v.string(), certPem: v.string() },
    returns: v.null(),
    handler: async (ctx, args) => {
        const controller = await controllerFor(ctx, args.controllerId)
        if (controller?.legacyTlsCertPem === args.certPem) {
            await ctx.db.patch(controller._id, { legacyTlsCertPem: undefined })
        }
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
            tlsCsrPem: v.optional(v.string()),
        }),
        v.null()
    ),
    handler: async (ctx, args) => {
        const controller = await controllerFor(ctx, args.controllerId)
        if (!controller) return null
        return {
            controllerId: controller.controllerId,
            lanIp: controller.lanIp,
            lanHostname: controller.lanHostname,
            tlsCsrPem: controller.tlsCsrPem,
        }
    },
})

/**
 * What the Controller may read about its LAN certificate: its hostname,
 * and the certificate once one is ordered for its own CSR. Never a key.
 */
export const getTlsStatus = internalQuery({
    args: { controllerId: v.string() },
    returns: v.union(
        v.object({
            hostname: v.string(),
            certPem: v.optional(v.string()),
            expiresAt: v.optional(v.number()),
            /** The CSR Convex holds and will order, if any. */
            pendingCsrPem: v.optional(v.string()),
            retireLegacy: v.boolean(),
        }),
        v.null()
    ),
    handler: async (ctx, args) => {
        const controller = await controllerFor(ctx, args.controllerId)
        if (!controller?.lanHostname) return null
        // A certificate whose key Convex made is not the Controller's.
        const ownCert =
            controller.tlsKeyPem === undefined &&
            controller.tlsCertPem !== undefined &&
            controller.tlsExpiresAt !== undefined
        return {
            hostname: controller.lanHostname,
            ...(ownCert
                ? {
                      certPem: controller.tlsCertPem,
                      expiresAt: controller.tlsExpiresAt,
                  }
                : {}),
            ...(controller.tlsCsrPem
                ? { pendingCsrPem: controller.tlsCsrPem }
                : {}),
            retireLegacy: ownCert && controller.legacyTlsCertPem !== undefined,
        }
    },
})

/**
 * Controllers with a LAN address, for the daily `renewExpiring` round:
 * `issueForController` refreshes each one's LAN DNS record, and orders only
 * for a CSR the Controller sent that is still waiting.
 */
export const listWithLanAddress = internalQuery({
    args: {},
    returns: v.array(v.string()),
    handler: async (ctx) => {
        const controllers = await ctx.db.query('controllers').take(200)
        const ids: string[] = []
        for (const controller of controllers) {
            if (!controller.lanIp) continue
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
    const spent = await spendBodyNonce(ctx, controllerId, body.nonce)
    if (spent) return spent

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
    const spent = await spendBodyNonce(ctx, body.controllerId, body.nonce)
    if (spent) return spent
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

/**
 * Needs a Controller session. Body: `{ installedFingerprint? }`, the SHA-256
 * of the leaf certificate the Controller serves. 200 `{ hostname, certPem?,
 * expiresAt? }`; 404 while the Controller has no LAN hostname. Once the
 * Controller reports it has installed the certificate for its own key, the
 * one whose key Convex made is revoked.
 */
export const getTlsHttp = httpAction(
    withControllerSession(async (ctx, req, controllerId) => {
        const request = await readJson(req)

        const status = await ctx.runQuery(internal.controllers.getTlsStatus, {
            controllerId,
        })
        if (!status) return jsonError(404, 'no_lan_hostname')
        const installed =
            status.certPem !== undefined &&
            typeof request?.installedFingerprint === 'string' &&
            request.installedFingerprint ===
                (await leafFingerprint(status.certPem))
        if (status.retireLegacy && installed) {
            await ctx.scheduler.runAfter(
                0,
                internal.acmeActions.revokeLegacyCertificate,
                { controllerId }
            )
        }
        const { retireLegacy: _, ...body } = status
        return json(200, body)
    })
)

/**
 * Needs a Controller session. Body: `{ csrPem }`, a PKCS #10 request for
 * the Controller's own LAN hostname, signed by the key the Controller made.
 * 202 once Convex has it; `issueForController` orders the certificate.
 */
export const tlsCsrHttp = httpAction(
    withControllerSession(async (ctx, req, controllerId) => {
        const body = await readJson(req)
        if (!body || typeof body.csrPem !== 'string') {
            return jsonError(400, 'malformed')
        }
        const controller = await ctx.runQuery(
            internal.controllers.getForIssue,
            {
                controllerId,
            }
        )
        if (!controller?.lanHostname) return jsonError(409, 'no_lan_hostname')

        const check = await ctx.runAction(
            internal.acmeActions.checkControllerCsr,
            {
                csrPem: body.csrPem,
                hostname: controller.lanHostname,
            }
        )
        if (check !== 'ok') return jsonError(400, check)

        await ctx.runMutation(internal.controllers.saveCsr, {
            controllerId,
            csrPem: body.csrPem,
        })
        await ctx.scheduler.runAfter(
            0,
            internal.acmeActions.issueForController,
            {
                controllerId,
            }
        )
        return json(202, { ok: true })
    })
)
