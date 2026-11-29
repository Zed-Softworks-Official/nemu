import { MINUTE, RateLimiter } from '@convex-dev/rate-limiter'
import {
    acceptableSigningKey,
    b64urlDecode,
    b64urlEncode,
    CONTROLLER_NONCE_LENGTH,
    verifyControllerRegistration,
    verifyControllerSession,
} from '@nemu/protocol/relay-crypto'
import { ConvexError } from 'convex/values'
import { components } from '../functions/_generated/api'
import type { MutationCtx } from '../functions/_generated/server'

// Controller authentication (ADR-0009, NEM-134). Convex issues a fresh,
// single-use nonce; the Controller signs it with its Ed25519 Controller
// identity key. Registration binds a new Controller ID to the key that signs
// it, and that binding never changes. A Controller session is minted only
// for a signature by the bound key. Refusals carry a code and nothing else.

/** A challenge nonce is good for this long. */
export const CHALLENGE_TTL_MS = 60_000

/** Core makes Controller IDs as `nemu_` and 64 random bits in hex. */
const CONTROLLER_ID_PATTERN = /^nemu_[0-9a-f]{16}$/
const MAX_NAME_LENGTH = 128
const MAX_LAN_IP_LENGTH = 64

export type ControllerAuthErrorCode =
    | 'malformed'
    | 'bad_challenge'
    | 'bad_signature'
    | 'key_mismatch'
    | 'unknown_controller'
    | 'rate_limited'

export function controllerAuthError(
    code: ControllerAuthErrorCode
): ConvexError<{ code: ControllerAuthErrorCode }> {
    const error = new ConvexError({ code })
    error.message = code
    return error
}

/** A refusal's code, or null for anything else. */
export function errorCode(error: unknown): string | null {
    return error instanceof ConvexError &&
        typeof error.data === 'object' &&
        error.data !== null &&
        'code' in error.data
        ? String(error.data.code)
        : null
}

const CONTROLLER_AUTH_ERROR_STATUS: Record<ControllerAuthErrorCode, number> = {
    malformed: 400,
    bad_challenge: 401,
    bad_signature: 403,
    unknown_controller: 404,
    key_mismatch: 409,
    rate_limited: 429,
}

export function controllerAuthErrorStatus(code: string): number | null {
    return code in CONTROLLER_AUTH_ERROR_STATUS
        ? CONTROLLER_AUTH_ERROR_STATUS[code as ControllerAuthErrorCode]
        : null
}

export function isControllerId(value: unknown): value is string {
    return typeof value === 'string' && CONTROLLER_ID_PATTERN.test(value)
}

export function isControllerName(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.length > 0 &&
        value.length <= MAX_NAME_LENGTH
    )
}

export function isLanIpField(value: unknown): value is string | undefined {
    return (
        value === undefined ||
        (typeof value === 'string' && value.length <= MAX_LAN_IP_LENGTH)
    )
}

/** A fresh nonce, base64url. Made in an HTTP action, where randomness is real. */
export function newNonce(): string {
    return b64urlEncode(
        crypto.getRandomValues(new Uint8Array(CONTROLLER_NONCE_LENGTH))
    )
}

export const controllerRateLimiter = new RateLimiter(components.rateLimiter, {
    /** Core asks for one at start, then about once an hour. */
    controllerChallenge: {
        kind: 'token bucket',
        rate: 20,
        period: MINUTE,
    },
})

export async function storeChallenge(
    ctx: MutationCtx,
    controllerId: string,
    nonce: string
): Promise<number> {
    const { ok } = await controllerRateLimiter.limit(
        ctx,
        'controllerChallenge',
        { key: controllerId }
    )
    if (!ok) throw controllerAuthError('rate_limited')
    const expiresAt = Date.now() + CHALLENGE_TTL_MS
    await ctx.db.insert('controllerChallenges', {
        controllerId,
        nonce,
        expiresAt,
    })
    return expiresAt
}

/**
 * Spends a nonce Convex issued for this Controller. A nonce is gone after
 * one try, whether the signature then checks or not.
 */
export async function consumeChallenge(
    ctx: MutationCtx,
    controllerId: string,
    nonce: string
): Promise<Uint8Array> {
    const row = await ctx.db
        .query('controllerChallenges')
        .withIndex('by_nonce', (q) => q.eq('nonce', nonce))
        .unique()
    if (!row) throw controllerAuthError('bad_challenge')
    await ctx.db.delete(row._id)
    const bytes = b64urlDecode(nonce)
    if (
        row.controllerId !== controllerId ||
        row.expiresAt <= Date.now() ||
        bytes === null ||
        bytes.length !== CONTROLLER_NONCE_LENGTH
    ) {
        throw controllerAuthError('bad_challenge')
    }
    return bytes
}

/** Controllers register their Ed25519 public key as standard base64. */
export function decodePublicKey(text: string): Uint8Array | null {
    try {
        const binary = atob(text)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i)
        }
        return bytes.length === 32 && acceptableSigningKey(bytes) ? bytes : null
    } catch {
        return null
    }
}

function decodeSignature(text: string): Uint8Array {
    const bytes = b64urlDecode(text)
    if (bytes === null || bytes.length !== 64) {
        throw controllerAuthError('bad_signature')
    }
    return bytes
}

export function checkRegistrationSignature(input: {
    controllerId: string
    publicKey: Uint8Array
    name: string
    lanIp: string
    nonce: Uint8Array
    signature: string
}): void {
    const { signature, ...registration } = input
    if (
        !verifyControllerRegistration(registration, decodeSignature(signature))
    ) {
        throw controllerAuthError('bad_signature')
    }
}

export function checkSessionSignature(input: {
    controllerId: string
    registeredKey: string
    nonce: Uint8Array
    signature: string
}): void {
    const key = decodePublicKey(input.registeredKey)
    if (
        key === null ||
        !verifyControllerSession(
            key,
            { controllerId: input.controllerId, nonce: input.nonce },
            decodeSignature(input.signature)
        )
    ) {
        throw controllerAuthError('bad_signature')
    }
}
