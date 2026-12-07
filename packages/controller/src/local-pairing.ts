// Local pairing without a Pairing code (ADR-0039, NEM-159), the Access
// Client's side. The Controller proves itself by signing the start with the
// identity key its Controller ID derives from (ADR-0041); the Access Client
// proves its Account with a `nemu-pairing` Clerk token, sealed to the
// Controller's encryption key. The wire shapes and transcripts live in
// `@nemu/protocol`.

import {
    type AccessClientApprovalStatus,
    APPROVAL_DENIED_ERROR_CODE,
    APPROVAL_EXPIRED_ERROR_CODE,
    ApiError,
    accessClientApprovalStatusSchema,
    CONTROLLER_ID_MISMATCH_ERROR_CODE,
    type PairingGrant,
    pairResponseSchema,
} from '@nemu/protocol'
import {
    b64urlDecode,
    LocalPairingError,
    openFirstOwnerRecoveryKey,
    type PairingStart,
    type SealedPairRequest,
    sealPairRequestKeepingReplyKey,
    verifyPairingStart,
} from '@nemu/protocol/relay-crypto'
import type {
    AccessClientEnrollment,
    AccessClientKeyStore,
    AccessClientKeys,
} from './access-client-keys.ts'
import {
    type GetPairingToken,
    requestPairingToken,
    verifiedEnrollment,
    WRONG_HOME_ERROR_CODE,
} from './pairing.ts'

/** Error code when pairing was cancelled before it finished. */
export const PAIRING_CANCELLED_ERROR_CODE = 'pairing_cancelled'

/** Where a local pairing run has got to. */
export type LocalPairingStep =
    /** Checking the Controller's signed start against its Controller ID. */
    | { step: 'verifyingController' }
    /** The Controller checked out; the sealed request is on its way. */
    | { step: 'pairing' }
    /** An approval request: waiting for another Access Client to approve. */
    | { step: 'awaitingApproval'; approvalId: string; expiresAt: string }

/** How the state machine follows and stops a run. */
export type LocalPairingProgress = {
    onStep?: (step: LocalPairingStep) => void
    /** Aborting stops the run, including an approval wait. */
    signal?: AbortSignal
    /**
     * Called once, after the keys are kept, with the Home's new Recovery
     * Key when this pairing claimed the Home as its first Owner (ADR-0012).
     * Show it to the Owner once and keep it nowhere: the Controller never
     * sends it again.
     */
    onRecoveryKey?: (recoveryKey: string) => void
}

export type PairLocallyInput = LocalPairingProgress & {
    /** The Controller the client chose: from its Invitation, Membership or a claim. */
    controllerId: string
    clientLabel: string
    /** Asked only after the Controller is verified. */
    getToken: GetPairingToken
    /** Where the new Access Client keys and Access grant are kept. */
    keyStore: AccessClientKeyStore
    /** How often to ask about a pending approval. Default 2 s. */
    pollIntervalMs?: number
}

/**
 * Where a pairing run's messages go: a Local link's handshakes. Each
 * returns Core's answer unparsed, or throws its refusal as an `ApiError`
 * carrying Core's code.
 */
export type PairingChannel = {
    start(): Promise<unknown>
    pair(request: SealedPairRequest): Promise<unknown>
    approvalStatus(approvalId: string): Promise<unknown>
}

const DEFAULT_POLL_INTERVAL_MS = 2_000
/** Past the approval's own expiry, the client stops waiting on its own. */
const APPROVAL_EXPIRY_GRACE_MS = 30_000

/** What a client tells the Owner when a signed start doesn't verify. */
export function pairingStartRefusal(error: LocalPairingError): ApiError {
    switch (error.code) {
        case 'wrong_home':
            return new ApiError(
                WRONG_HOME_ERROR_CODE,
                'This Controller belongs to a different Home'
            )
        // A Controller showing the real key but unable to sign with it is an
        // impostor too.
        case 'controller_id_mismatch':
        case 'bad_signature':
            return new ApiError(
                CONTROLLER_ID_MISMATCH_ERROR_CODE,
                'This Controller is not the one for this Home'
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
 * Pairs without a code:
 *
 * 1. starts a run and checks that the Controller's signed start is signed by
 *    the key `controllerId` derives from (nothing secret is made or sent
 *    before this passes);
 * 2. makes new keys and sends the sealed pair request with a `nemu-pairing`
 *    token;
 * 3. waits on an approval when the Controller asks for one;
 * 4. verifies the Access grant and pins the Controller's keys from the
 *    verified start.
 */
export async function pairOver(
    channel: PairingChannel,
    input: PairLocallyInput
): Promise<AccessClientEnrollment> {
    const { signal } = input

    input.onStep?.({ step: 'verifyingController' })
    const started = await channel.start()
    throwIfAborted(signal)

    let start: PairingStart
    try {
        start = verifyPairingStart(started, {
            controllerId: input.controllerId,
        })
    } catch (error) {
        if (error instanceof LocalPairingError) throw pairingStartRefusal(error)
        throw error
    }

    input.onStep?.({ step: 'pairing' })
    const pairingToken = await requestPairingToken(input.getToken)
    throwIfAborted(signal)
    const keys = await input.keyStore.generate()
    const { sealed, replyKey } = await sealPairRequestKeepingReplyKey({
        start,
        request: {
            pairingToken,
            signingKey: keys.signingKey,
            encryptionKey: keys.encryptionKey,
            label: input.clientLabel,
        },
        accessClientSigner: keys.signer,
    })
    throwIfAborted(signal)
    const answered = await channel.pair(sealed)
    throwIfAborted(signal)
    const reply = pairResponseSchema.parse(answered)

    const paired =
        reply.outcome === 'paired'
            ? reply
            : await awaitApproval(
                  channel,
                  reply.approvalId,
                  reply.expiresAt,
                  input
              )

    const recoveryKey =
        reply.outcome === 'paired' && reply.recoveryKey
            ? firstOwnerRecoveryKey(
                  reply.recoveryKey,
                  replyKey,
                  start.controllerId,
                  reply.accessClientId
              )
            : null
    const enrollment = await keep(paired, start, keys, input.keyStore)
    if (recoveryKey) input.onRecoveryKey?.(recoveryKey)
    return enrollment
}

/** Opens the Recovery Key a First-Owner claim's reply carries. */
function firstOwnerRecoveryKey(
    sealed: string,
    replyKey: Uint8Array,
    controllerId: string,
    accessClientId: string
): string {
    const bytes = b64urlDecode(sealed)
    try {
        if (!bytes) throw new Error('not base64url')
        return openFirstOwnerRecoveryKey({
            replyKey,
            controllerId,
            accessClientId,
            sealed: bytes,
        })
    } catch {
        throw new ApiError(
            'protocol_mismatch',
            'The Controller sent a Recovery Key this device could not read'
        )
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
    channel: PairingChannel,
    approvalId: string,
    expiresAt: string,
    input: PairLocallyInput
): Promise<PairingGrant> {
    const { signal } = input
    const interval = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    let deadline = Date.parse(expiresAt) + APPROVAL_EXPIRY_GRACE_MS
    input.onStep?.({ step: 'awaitingApproval', approvalId, expiresAt })

    for (;;) {
        await sleep(interval, signal)
        let status: AccessClientApprovalStatus
        try {
            status = accessClientApprovalStatusSchema.parse(
                await channel.approvalStatus(approvalId)
            )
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
