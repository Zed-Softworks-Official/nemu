import { internal } from '../functions/_generated/api'
import type { ActionCtx } from '../functions/_generated/server'
import { sessionController } from './auth'

// Helpers for the Convex HTTP actions.

export function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    })
}

export function jsonError(status: number, error: string): Response {
    return json(status, { error })
}

/** The request's JSON object, or null when it is not one. */
export async function readJson(
    req: Request
): Promise<Record<string, unknown> | null> {
    try {
        const body: unknown = await req.json()
        return typeof body === 'object' && body !== null && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : null
    } catch {
        return null
    }
}

/**
 * A Controller endpoint (NEM-134): refuses a request without a Controller
 * session with 401, and one from an instance a restore retired with 409
 * `retired_epoch` (NEM-147), and hands the handler the Controller it names.
 */
export function withControllerSession(
    handler: (
        ctx: ActionCtx,
        req: Request,
        controllerId: string
    ) => Promise<Response>
): (ctx: ActionCtx, req: Request) => Promise<Response> {
    return async (ctx, req) => {
        const session = await sessionController(ctx)
        if (!session) return jsonError(401, 'unauthorized')
        if (await ctx.runQuery(internal.controllers.isRetired, session)) {
            return jsonError(409, 'retired_epoch')
        }
        return await handler(ctx, req, session.controllerId)
    }
}
