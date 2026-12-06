import type { ActionCtx, MutationCtx, QueryCtx } from '@nemu/cloud/server'
import type { UserIdentity } from 'convex/server'
import { isControllerIssuer } from './controllerAuth'
import {
    INITIAL_IDENTITY_EPOCH,
    isRetiredEpoch,
    parseIdentityEpoch,
    retiredEpochError,
} from './identityEpoch'

export type Identity = {
    subject: string
    tokenIdentifier: string
    issuer: string
    name?: string
    email?: string
}

export type ControllerIdentity = {
    controllerId: string
    tokenIdentifier: string
    issuer: string
    /** The identity epoch the session's Controller instance runs at. */
    identityEpoch: number
}

/**
 * The identity epoch a Controller session states (NEM-147). Convex passes
 * a custom top-level JWT claim through `getUserIdentity()` under its own
 * name, a number staying a number: checked against a local Convex backend
 * with a session `mintControllerSession` signed (NEM-481).
 */
function sessionIdentityEpoch(identity: UserIdentity): number {
    return parseIdentityEpoch(identity.identityEpoch) ?? INITIAL_IDENTITY_EPOCH
}

export async function requireIdentity(
    ctx: QueryCtx | MutationCtx
): Promise<Identity> {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) {
        throw new Error('Not authenticated')
    }
    if (isControllerIssuer(identity.issuer)) {
        throw new Error('Not authenticated')
    }
    return {
        subject: identity.subject,
        tokenIdentifier: identity.tokenIdentifier,
        issuer: identity.issuer,
        name: identity.name,
        email: identity.email,
    }
}

export async function requireControllerIdentity(
    ctx: QueryCtx | MutationCtx
): Promise<ControllerIdentity> {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) {
        throw new Error('Not authenticated')
    }
    if (!isControllerIssuer(identity.issuer)) {
        throw new Error('Controller authentication required')
    }
    const identityEpoch = sessionIdentityEpoch(identity)
    if (await isRetiredEpoch(ctx, identity.subject, identityEpoch)) {
        throw retiredEpochError()
    }
    return {
        controllerId: identity.subject,
        tokenIdentifier: identity.tokenIdentifier,
        issuer: identity.issuer,
        identityEpoch,
    }
}

/**
 * The Controller an HTTP request's Controller session names, or null when
 * the request carries none (an Account's session is not one).
 */
export async function sessionControllerId(
    ctx: Pick<ActionCtx, 'auth'>
): Promise<string | null> {
    return (await sessionController(ctx))?.controllerId ?? null
}

/**
 * The Controller an HTTP request's Controller session names and the
 * identity epoch it states, or null when the request carries none.
 */
export async function sessionController(
    ctx: Pick<ActionCtx, 'auth'>
): Promise<{ controllerId: string; identityEpoch: number } | null> {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity || !isControllerIssuer(identity.issuer)) return null
    return {
        controllerId: identity.subject,
        identityEpoch: sessionIdentityEpoch(identity),
    }
}

/**
 * The Account an HTTP request's session names, or null when it carries none
 * (a Controller session is not one).
 */
export async function sessionAccountId(
    ctx: Pick<ActionCtx, 'auth'>
): Promise<string | null> {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity || isControllerIssuer(identity.issuer)) return null
    return identity.subject
}
