import { httpRouter } from 'convex/server'
import { sessionAccountId } from '../lib/auth'
import { errorCode } from '../lib/errors'
import { json, jsonError, readJson, withControllerSession } from '../lib/http'
import type { PublishOutcome } from '../lib/projections'
import { parseSealedToClient } from '../lib/relay'
import { requestPublicNetwork } from '../lib/setup'
import { internal } from './_generated/api'
import { type ActionCtx, httpAction } from './_generated/server'
import { clerkWebhookHttp } from './clerk'
import {
    deleteOlderGenerationsHttp,
    downloadHttp,
    identityEpochHttp,
    optInHttp,
    recordHttp,
    statusHttp,
    uploadUrlHttp,
} from './cloudBackups'
import {
    challengeHttp,
    deregisterHttp,
    registerHttp,
    sessionHttp,
} from './controllers'

// Controller endpoints (ADR-0009, NEM-134). A Controller proves itself only
// at `/controllers/register` and `/controllers/session`, by signing a nonce
// from `/controllers/challenge`. Every other Controller endpoint accepts only
// the Controller session that `/controllers/session` mints, sent as a bearer
// token, and serves only the Controller it names.

const http = httpRouter()

http.route({
    path: '/controllers/challenge',
    method: 'POST',
    handler: challengeHttp,
})

http.route({
    path: '/controllers/register',
    method: 'POST',
    handler: registerHttp,
})

http.route({
    path: '/controllers/session',
    method: 'POST',
    handler: sessionHttp,
})

http.route({
    path: '/controllers/deregister',
    method: 'POST',
    handler: deregisterHttp,
})

/** Needs a Controller session; lists that Controller's sealed requests. */
export const relayPendingHttp = httpAction(
    withControllerSession(async (ctx, _req, controllerId) => {
        const exists = await ctx.runQuery(internal.relay.controllerExists, {
            controllerId,
        })
        if (!exists) {
            return jsonError(404, 'Controller not found')
        }

        const messages = await ctx.runQuery(
            internal.relay.pendingForController,
            {
                controllerId,
            }
        )

        return json(200, { messages })
    })
)

/**
 * Needs a Controller session. Body: `{ sealed }`, a response or push from
 * that Controller.
 */
export const relayRespondHttp = httpAction(
    withControllerSession(async (ctx, req, controllerId) => {
        const body = await readJson(req)
        if (!body) return jsonError(400, 'Invalid JSON')

        // Privacy: a bad envelope gets a fixed message, never an echo of itself.
        const sealed = parseSealedToClient(body.sealed)
        if (!sealed) {
            return jsonError(400, 'malformed')
        }

        try {
            const id = await ctx.runMutation(internal.relay.respondInternal, {
                controllerId,
                sealed,
            })
            return json(200, { ok: true, id })
        } catch (error) {
            if (
                error instanceof Error &&
                error.message === 'Controller not found'
            ) {
                return jsonError(404, 'Controller not found')
            }
            if (errorCode(error) === 'wrong_controller') {
                return jsonError(403, 'wrong_controller')
            }
            return jsonError(500, 'Failed to respond')
        }
    })
)

/**
 * A signed projection endpoint. Needs a Controller session. Body:
 * `{ signed }`, a projection from that Controller's outbox. 200
 * `{ outcome: 'stored' | 'stale' }`; both mean Core may mark it published.
 */
function projectionPublishHttp(
    publish: (
        ctx: ActionCtx,
        controllerId: string,
        signed: unknown
    ) => Promise<PublishOutcome>
) {
    return httpAction(
        withControllerSession(async (ctx, req, controllerId) => {
            const body = await readJson(req)
            if (!body) return jsonError(400, 'Invalid JSON')

            try {
                const outcome = await publish(
                    ctx,
                    controllerId,
                    body.signed ?? null
                )
                return json(200, { outcome })
            } catch (error) {
                // Privacy: codes only, never an echo of the projection.
                const code = errorCode(error)
                switch (code) {
                    case 'malformed':
                        return jsonError(400, 'malformed')
                    case 'unknown_controller':
                        return jsonError(404, 'Controller not found')
                    case 'bad_signature':
                    case 'wrong_controller':
                        return jsonError(403, code)
                    default:
                        return jsonError(500, 'Failed to publish')
                }
            }
        })
    )
}

/** Signed Membership routing projections (NEM-133). */
export const membershipPublishHttp = projectionPublishHttp(
    async (ctx, controllerId, signed) =>
        await ctx.runMutation(internal.relay.publishMembershipInternal, {
            controllerId,
            signed,
        })
)

/** Signed Invitation projections (NEM-135). */
export const invitationPublishHttp = projectionPublishHttp(
    async (ctx, controllerId, signed) =>
        await ctx.runMutation(internal.invitations.publishInternal, {
            controllerId,
            signed,
        })
)

http.route({
    path: '/invitations/publish',
    method: 'POST',
    handler: invitationPublishHttp,
})

http.route({
    path: '/membership/publish',
    method: 'POST',
    handler: membershipPublishHttp,
})

http.route({
    path: '/relay/pending',
    method: 'POST',
    handler: relayPendingHttp,
})

http.route({
    path: '/relay/respond',
    method: 'POST',
    handler: relayRespondHttp,
})

/**
 * Needs a Controller session. Body: `{ open: true, closesAt }` (ms) or
 * `{ open: false }`. An HTTP route because only a request carries the
 * address Convex keeps while the window is open.
 */
export const claimWindowHttp = httpAction(
    withControllerSession(async (ctx, req, controllerId) => {
        const body = await readJson(req)
        if (body?.open === false) {
            await ctx.runMutation(internal.setup.closeClaimWindow, {
                controllerId,
            })
            return json(200, { ok: true })
        }
        if (body?.open !== true || typeof body.closesAt !== 'number') {
            return jsonError(400, 'malformed')
        }
        const publicNetwork = requestPublicNetwork(req)
        if (!publicNetwork) return jsonError(400, 'no_client_address')

        try {
            await ctx.runMutation(internal.setup.openClaimWindow, {
                controllerId,
                publicNetwork,
                closesAt: body.closesAt,
            })
            return json(200, { ok: true })
        } catch (error) {
            if (errorCode(error) === 'unknown_controller') {
                return jsonError(404, 'Controller not found')
            }
            return jsonError(500, 'Failed to report the Claim window')
        }
    })
)

// The dashboard calls the listing from its own origin with an Account bearer
// token and no cookies, so any origin may read it.
const LISTING_CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET',
    'Access-Control-Allow-Headers': 'Authorization',
    'Access-Control-Max-Age': '600',
}

function withCors(response: Response): Response {
    for (const [name, value] of Object.entries(LISTING_CORS)) {
        response.headers.set(name, value)
    }
    return response
}

/**
 * Needs an Account session. The Controllers whose Claim window is open on
 * the caller's public network: `{ controllers: [{ controllerId, name }] }`.
 * An HTTP route because a query over the websocket carries no address.
 */
export const onYourNetworkHttp = httpAction(async (ctx, req) => {
    if (!(await sessionAccountId(ctx))) {
        return withCors(jsonError(401, 'unauthorized'))
    }
    const publicNetwork = requestPublicNetwork(req)
    const controllers = publicNetwork
        ? await ctx.runQuery(internal.setup.controllersOnNetwork, {
              publicNetwork,
          })
        : []
    return withCors(json(200, { controllers }))
})

http.route({
    path: '/controllers/claim-window',
    method: 'POST',
    handler: claimWindowHttp,
})

http.route({
    path: '/controllers/on-your-network',
    method: 'GET',
    handler: onYourNetworkHttp,
})

http.route({
    path: '/controllers/on-your-network',
    method: 'OPTIONS',
    handler: httpAction(
        async () => new Response(null, { status: 204, headers: LISTING_CORS })
    ),
})

// Cloud backups (ADR-0050, NEM-462). Each POST needs a Controller session
// and serves only that Controller. A download is a GET whose grant token is
// the credential, so a browser link works.
for (const [path, handler] of [
    ['/backups/opt-in', optInHttp],
    ['/backups/status', statusHttp],
    ['/backups/upload-url', uploadUrlHttp],
    ['/backups/record', recordHttp],
    ['/backups/delete-older-generations', deleteOlderGenerationsHttp],
    ['/backups/identity-epoch', identityEpochHttp],
] as const) {
    http.route({ path, method: 'POST', handler })
}

http.route({
    path: '/backups/download',
    method: 'GET',
    handler: downloadHttp,
})

/** Clerk Billing webhooks, signed by Svix: an Account's Plan. */
http.route({
    path: '/clerk/webhook',
    method: 'POST',
    handler: clerkWebhookHttp,
})

export default http
