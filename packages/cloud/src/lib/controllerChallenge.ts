import {
    acceptableSigningKey,
    b64urlDecode,
    b64urlEncode,
    CONTROLLER_NONCE_LENGTH,
    verifyControllerRegistration,
    verifyControllerSession,
} from '@nemu/protocol/relay-crypto'
import { ConvexError } from 'convex/values'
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

const NONCE_LABEL = new TextEncoder().encode('nemu-controller-challenge-v1')
const NONCE_TIME_BYTES = 8
const NONCE_RANDOM_BYTES = 8
const NONCE_MAC_BYTES =
    CONTROLLER_NONCE_LENGTH - NONCE_TIME_BYTES - NONCE_RANDOM_BYTES

/**
 * The key Convex MACs its nonces with, derived from the Controller session
 * signing key so there is no second secret to configure.
 */
async function nonceKey(): Promise<CryptoKey> {
    const secret = process.env.CONTROLLER_JWT_PRIVATE_KEY
    if (!secret) throw new Error('CONTROLLER_JWT_PRIVATE_KEY is not configured')
    const material = await crypto.subtle.digest(
        'SHA-256',
        new Uint8Array([...NONCE_LABEL, ...new TextEncoder().encode(secret)])
    )
    return await crypto.subtle.importKey(
        'raw',
        material,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    )
}

async function nonceMac(
    controllerId: string,
    head: Uint8Array
): Promise<Uint8Array> {
    const id = new TextEncoder().encode(controllerId)
    const message = new Uint8Array(4 + id.length + head.length)
    new DataView(message.buffer).setUint32(0, id.length)
    message.set(id, 4)
    message.set(head, 4 + id.length)
    const mac = await crypto.subtle.sign('HMAC', await nonceKey(), message)
    return new Uint8Array(mac).subarray(0, NONCE_MAC_BYTES)
}

/**
 * A fresh nonce for this Controller, base64url: its expiry, random bytes
 * and a MAC over both and the Controller ID. Issuing one stores nothing, so
 * nobody can exhaust a Controller's challenges by asking for them.
 */
export async function issueNonce(
    controllerId: string
): Promise<{ nonce: string; expiresAt: number }> {
    const expiresAt = Date.now() + CHALLENGE_TTL_MS
    const head = new Uint8Array(NONCE_TIME_BYTES + NONCE_RANDOM_BYTES)
    new DataView(head.buffer).setBigUint64(0, BigInt(expiresAt))
    head.set(
        crypto.getRandomValues(new Uint8Array(NONCE_RANDOM_BYTES)),
        NONCE_TIME_BYTES
    )
    const nonce = new Uint8Array(CONTROLLER_NONCE_LENGTH)
    nonce.set(head)
    nonce.set(await nonceMac(controllerId, head), head.length)
    return { nonce: b64urlEncode(nonce), expiresAt }
}

/**
 * Checks a nonce Convex issued for this Controller and that has not
 * expired. Returns its expiry, or throws `bad_challenge`. Whether it was
 * already used is `spendChallenge`'s to check.
 */
export async function checkNonce(
    controllerId: string,
    nonce: string
): Promise<number> {
    const bytes = b64urlDecode(nonce)
    if (bytes === null || bytes.length !== CONTROLLER_NONCE_LENGTH) {
        throw controllerAuthError('bad_challenge')
    }
    const head = bytes.subarray(0, NONCE_TIME_BYTES + NONCE_RANDOM_BYTES)
    const expected = await nonceMac(controllerId, head)
    const mac = bytes.subarray(head.length)
    let difference = 0
    for (let i = 0; i < NONCE_MAC_BYTES; i++) {
        difference |= (mac[i] ?? 0) ^ (expected[i] ?? 0)
    }
    const expiresAt = Number(
        new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(0)
    )
    const now = Date.now()
    if (
        difference !== 0 ||
        expiresAt <= now ||
        expiresAt > now + CHALLENGE_TTL_MS
    ) {
        throw controllerAuthError('bad_challenge')
    }
    return expiresAt
}

/**
 * Records a checked nonce as used. Runs in its own mutation, before the
 * signature is checked, so a nonce is gone after one try whatever happens
 * next. Returns false when it was already used.
 */
export async function spendNonce(
    ctx: MutationCtx,
    controllerId: string,
    nonce: string,
    expiresAt: number
): Promise<boolean> {
    const spent = await ctx.db
        .query('spentControllerChallenges')
        .withIndex('by_nonce', (q) => q.eq('nonce', nonce))
        .unique()
    if (spent) return false
    await ctx.db.insert('spentControllerChallenges', {
        controllerId,
        nonce,
        expiresAt,
    })
    return true
}

export function nonceBytes(nonce: string): Uint8Array {
    const bytes = b64urlDecode(nonce)
    if (bytes === null || bytes.length !== CONTROLLER_NONCE_LENGTH) {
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
