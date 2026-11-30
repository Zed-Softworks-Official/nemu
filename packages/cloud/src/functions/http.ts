import { httpRouter } from 'convex/server'
import { sessionControllerId } from '../lib/auth'
import { errorCode } from '../lib/controllerChallenge'
import { parseSealedToClient } from '../lib/relay'
import { internal } from './_generated/api'
import { httpAction } from './_generated/server'
import {
    challengeHttp,
    getTlsHttp,
    registerHttp,
    sessionHttp,
    tlsCsrHttp,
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
    path: '/controllers/tls',
    method: 'POST',
    handler: getTlsHttp,
})

http.route({
    path: '/controllers/tls/csr',
    method: 'POST',
    handler: tlsCsrHttp,
})

function jsonError(status: number, error: string): Response {
    return new Response(JSON.stringify({ error }), {
        status,
        headers: { 'Content-Type': 'application/json' },
    })
}

/** Needs a Controller session; lists that Controller's sealed requests. */
export const relayPendingHttp = httpAction(async (ctx) => {
    const controllerId = await sessionControllerId(ctx)
    if (!controllerId) return jsonError(401, 'unauthorized')

    const exists = await ctx.runQuery(internal.relay.controllerExists, {
        controllerId,
    })
    if (!exists) {
        return jsonError(404, 'Controller not found')
    }

    const messages = await ctx.runQuery(internal.relay.pendingForController, {
        controllerId,
    })

    return new Response(JSON.stringify({ messages }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    })
})

/**
 * Needs a Controller session. Body: `{ sealed }`, a response or push from
 * that Controller.
 */
export const relayRespondHttp = httpAction(async (ctx, req) => {
    const controllerId = await sessionControllerId(ctx)
    if (!controllerId) return jsonError(401, 'unauthorized')

    let body: { sealed?: unknown }
    try {
        body = await req.json()
    } catch {
        return jsonError(400, 'Invalid JSON')
    }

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
        return new Response(JSON.stringify({ ok: true, id }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })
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

/**
 * A signed projection endpoint. Needs a Controller session. Body:
 * `{ signed }`, a projection from that Controller's outbox. 200
 * `{ outcome: 'stored' | 'stale' }`; both mean Core may mark it published.
 */
function projectionPublishHttp(
    publish: (
        ctx: Parameters<Parameters<typeof httpAction>[0]>[0],
        controllerId: string,
        signed: unknown
    ) => Promise<'stored' | 'stale'>
) {
    return httpAction(async (ctx, req) => {
        const controllerId = await sessionControllerId(ctx)
        if (!controllerId) return jsonError(401, 'unauthorized')

        let body: { signed?: unknown }
        try {
            body = await req.json()
        } catch {
            return jsonError(400, 'Invalid JSON')
        }

        try {
            const outcome = await publish(
                ctx,
                controllerId,
                body.signed ?? null
            )
            return new Response(JSON.stringify({ outcome }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            })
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

export default http
