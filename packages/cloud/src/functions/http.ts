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
import { healthAlertHttp } from './healthPush'
import { polarWebhookHttp } from './polar'
import { claimHttp, recordHttp as trialRecordHttp } from './trials'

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

export const relayRespondHttp = httpAction(
    withControllerSession(async (ctx, req, controllerId) => {
        const body = await readJson(req)
        if (!body) return jsonError(400, 'Invalid JSON')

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

export const membershipPublishHttp = projectionPublishHttp(
    async (ctx, controllerId, signed) =>
        await ctx.runMutation(internal.relay.publishMembershipInternal, {
            controllerId,
            signed,
        })
)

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
    path: '/controllers/health-alert',
    method: 'POST',
    handler: healthAlertHttp,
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

for (const [path, handler] of [
    ['/trials/claim', claimHttp],
    ['/trials/record', trialRecordHttp],
] as const) {
    http.route({ path, method: 'POST', handler })
}

http.route({
    path: '/clerk/webhook',
    method: 'POST',
    handler: clerkWebhookHttp,
})

http.route({
    path: '/polar/webhook',
    method: 'POST',
    handler: polarWebhookHttp,
})

export default http
