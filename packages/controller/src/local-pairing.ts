// Local pairing without a Pairing code (ADR-0039, NEM-159), the Access
// Client's side. The Controller proves itself by signing the start with the
// identity key it registered in Convex; the Access Client proves its Account
// with its Clerk session token, sealed to the Controller's encryption key.
// The wire shapes and transcripts live in `@nemu/protocol`.

import {
    type AccessClientApprovalStatus,
    APPROVAL_DENIED_ERROR_CODE,
    APPROVAL_EXPIRED_ERROR_CODE,
    ApiError,
    accessClientApprovalStatusSchema,
    CONTROLLER_KEY_MISMATCH_ERROR_CODE,
    CONTROLLER_UNREGISTERED_ERROR_CODE,
    type PairingGrant,
    pairResponseSchema,
} from '@nemu/protocol'
import {
    b64urlDecode,
    LocalPairingError,
    type PairingStart,
    sealPairRequest,
    verifyPairingStart,
} from '@nemu/protocol/relay-crypto'
import type {
    AccessClientEnrollment,
    AccessClientKeyStore,
    AccessClientKeys,
} from './access-client-keys.ts'
import { createControllerHttp } from './http.ts'
import { verifiedEnrollment, WRONG_HOME_ERROR_CODE } from './pairing.ts'

/** Error code when pairing was cancelled before it finished. */
export const PAIRING_CANCELLED_ERROR_CODE = 'pairing_cancelled'

/** Error code when there is no Clerk session token to pair with. */
export const SIGNED_OUT_ERROR_CODE = 'signed_out'

/** Error code when Convex could not be asked about the Controller. */
export const CLOUD_UNREACHABLE_ERROR_CODE = 'cloud_unreachable'

/** Where a local pairing run has got to. */
export type LocalPairingStep =
    /** Checking the Controller's signed start against Convex. */
    | { step: 'verifyingController' }
    /** The Controller checked out; the sealed request is on its way. */
    | { step: 'pairing' }
    /** A Member's new Access Client: waiting for another one to approve. */
    | { step: 'awaitingApproval'; approvalId: string; expiresAt: string }

/** How the state machine follows and stops a run. */
export type LocalPairingProgress = {
    onStep?: (step: LocalPairingStep) => void
    /** Aborting stops the run, including an approval wait. */
    signal?: AbortSignal
}

/** What Convex holds for a Controller (`controllers.getByControllerId`). */
export type RegisteredController = {
    /** The Ed25519 identity key, as Convex stores it (standard base64). */
    publicKey: string
}

export type PairLocallyInput = LocalPairingProgress & {
    /** The Controller the client chose: from its Invitation, Membership or a claim. */
    controllerId: string
    clientLabel: string
    /** Convex's public `controllers.getByControllerId`; `null` when unregistered. */
    lookupController: (
        controllerId: string
    ) => Promise<RegisteredController | null>
    /**
     * The Clerk session token (template `convex`). Asked for only after the
     * Controller is verified; `null` when signed out.
     */
    sessionToken: () => Promise<string | null>
    /** Where the new Access Client keys and Access grant are kept. */
    keyStore: AccessClientKeyStore
    /** How often to ask about a pending approval. Default 2 s. */
    pollIntervalMs?: number
}

export type PairLocallyResult = {
    baseUrl: string
    enrollment: AccessClientEnrollment
}

const DEFAULT_POLL_INTERVAL_MS = 2_000
/** Past the approval's own expiry, the client stops waiting on its own. */
const APPROVAL_EXPIRY_GRACE_MS = 30_000

/**
 * Convex keeps the identity key as standard base64; Core's wire format is
 * base64url. Either decodes to the same 32 bytes, or to null.
 */
export function decodeRegisteredKey(text: string): Uint8Array | null {
    const url = text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const bytes = b64urlDecode(url)
    return bytes?.length === 32 ? bytes : null
}

function refusal(error: LocalPairingError): ApiError {
    switch (error.code) {
        case 'wrong_home':
            return new ApiError(
                WRONG_HOME_ERROR_CODE,
                'This Controller belongs to a different Home'
            )
        case 'controller_unregistered':
            return new ApiError(
                CONTROLLER_UNREGISTERED_ERROR_CODE,
                'This Controller has not registered with Nemu cloud yet'
            )
        // A Controller showing the registered key but unable to sign with it
        // is an impostor too.
        case 'controller_key_mismatch':
        case 'bad_signature':
            return new ApiError(
                CONTROLLER_KEY_MISMATCH_ERROR_CODE,
                'This Controller is not the one registered for this Home'
            )
        default:
            return new ApiError(
                'protocol_mismatch',
                'The Controller sent a malformed pairing start'
            )
    }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        throw new ApiError(
            PAIRING_CANCELLED_ERROR_CODE,
            'Pairing was cancelled'
        )
    }
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
    throwIfAborted(signal)
    return new Promise((resolve, reject) => {
        const timer = setTimeout(done, ms)
        function done() {
            signal?.removeEventListener('abort', aborted)
            resolve()
        }
        function aborted() {
            clearTimeout(timer)
            reject(
                new ApiError(
                    PAIRING_CANCELLED_ERROR_CODE,
                    'Pairing was cancelled'
                )
            )
        }
        signal?.addEventListener('abort', aborted, { once: true })
    })
}

function transient(error: unknown): boolean {
    return (
        error instanceof ApiError &&
        (error.code === 'network_error' || error.code === 'timeout')
    )
}

/**
 * Pairs on the home network without a code:
 *
 * 1. starts a run and checks the Controller's signed start against the
 *    identity key Convex holds for `controllerId` (nothing secret is made or
 *    sent before this passes);
 * 2. makes new keys and sends the sealed pair request with the session
 *    token;
 * 3. waits on an approval when the Controller asks for one;
 * 4. verifies the Access grant and pins the Controller's keys from the
 *    verified start.
 */
export async function pairLocally(
    baseUrl: string,
    input: PairLocallyInput
): Promise<PairLocallyResult> {
    const { signal } = input
    const normalized = baseUrl.replace(/\/$/, '')
    const http = createControllerHttp(normalized, { timeoutMs: 8_000 })

    input.onStep?.({ step: 'verifyingController' })
    const { data: started } = await http.post('/api/pairing/runs')
    throwIfAborted(signal)

    let registered: RegisteredController | null
    try {
        registered = await input.lookupController(input.controllerId)
    } catch {
        throw new ApiError(
            CLOUD_UNREACHABLE_ERROR_CODE,
            'Could not reach Nemu cloud to check this Controller. Try again.'
        )
    }
    throwIfAborted(signal)
    let registeredSigningKey: Uint8Array | null = null
    if (registered) {
        registeredSigningKey = decodeRegisteredKey(registered.publicKey)
        // A record we cannot read names no key the Controller could match.
        if (!registeredSigningKey) {
            throw refusal(new LocalPairingError('controller_key_mismatch'))
        }
    }

    let start: PairingStart
    try {
        start = verifyPairingStart(started, {
            controllerId: input.controllerId,
            registeredSigningKey,
        })
    } catch (error) {
        if (error instanceof LocalPairingError) throw refusal(error)
        throw error
    }

    input.onStep?.({ step: 'pairing' })
    const sessionToken = await input.sessionToken()
    throwIfAborted(signal)
    if (!sessionToken) {
        throw new ApiError(
            SIGNED_OUT_ERROR_CODE,
            'Sign in again to pair this device.'
        )
    }
    const keys = await input.keyStore.generate()
    const sealed = await sealPairRequest({
        start,
        request: {
            sessionToken,
            signingKey: keys.signingKey,
            encryptionKey: keys.encryptionKey,
            label: input.clientLabel,
        },
        accessClientSigner: keys.signer,
    })
    throwIfAborted(signal)
    const { data: answered } = await http.post(
        `/api/pairing/runs/${encodeURIComponent(start.runId)}/pair`,
        sealed
    )
    throwIfAborted(signal)
    const reply = pairResponseSchema.parse(answered)

    const paired =
        reply.outcome === 'paired'
            ? reply
            : await awaitApproval(
                  http,
                  reply.approvalId,
                  reply.expiresAt,
                  input
              )

    return {
        baseUrl: normalized,
        enrollment: await keep(paired, start, keys, input.keyStore),
    }
}

async function keep(
    paired: PairingGrant,
    start: PairingStart,
    keys: AccessClientKeys,
    keyStore: AccessClientKeyStore
): Promise<AccessClientEnrollment> {
    const enrollment = verifiedEnrollment(
        paired,
        start.controllerId,
        { signingKey: start.signingKey, encryptionKey: start.encryptionKey },
        keys
    )
    await keyStore.save({ keys, enrollment })
    return enrollment
}

async function awaitApproval(
    http: ReturnType<typeof createControllerHttp>,
    approvalId: string,
    expiresAt: string,
    input: PairLocallyInput
): Promise<PairingGrant> {
    const { signal } = input
    const interval = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    const path = `/api/pairing/approvals/${encodeURIComponent(approvalId)}`
    let deadline = Date.parse(expiresAt) + APPROVAL_EXPIRY_GRACE_MS
    input.onStep?.({ step: 'awaitingApproval', approvalId, expiresAt })

    for (;;) {
        await sleep(interval, signal)
        let status: AccessClientApprovalStatus
        try {
            const { data } = await http.get(path)
            status = accessClientApprovalStatusSchema.parse(data)
        } catch (error) {
            throwIfAborted(signal)
            // A phone that drops off Wi-Fi for a moment keeps waiting.
            if (!transient(error) || Date.now() > deadline) throw error
            continue
        }
        throwIfAborted(signal)
        switch (status.state) {
            case 'approved':
                return status
            case 'denied':
                throw new ApiError(
                    APPROVAL_DENIED_ERROR_CODE,
                    'This device was denied'
                )
            case 'expired':
                throw new ApiError(
                    APPROVAL_EXPIRED_ERROR_CODE,
                    'Nobody approved this device in time'
                )
            case 'pending': {
                const next = Date.parse(status.expiresAt)
                if (!Number.isNaN(next)) {
                    deadline = next + APPROVAL_EXPIRY_GRACE_MS
                }
                if (Date.now() > deadline) {
                    throw new ApiError(
                        APPROVAL_EXPIRED_ERROR_CODE,
                        'Nobody approved this device in time'
                    )
                }
            }
        }
    }
}
