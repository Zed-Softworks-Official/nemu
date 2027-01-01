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

export const PAIRING_CANCELLED_ERROR_CODE = 'pairing_cancelled'

export type LocalPairingStep =
    | { step: 'verifyingController' }
    | { step: 'pairing' }
    | { step: 'awaitingApproval'; approvalId: string; expiresAt: string }

export type LocalPairingProgress = {
    onStep?: (step: LocalPairingStep) => void
    signal?: AbortSignal
    onRecoveryKey?: (recoveryKey: string) => void
}

export type PairLocallyInput = LocalPairingProgress & {
    controllerId: string
    clientLabel: string
    getToken: GetPairingToken
    keyStore: AccessClientKeyStore
    pollIntervalMs?: number
}

export type PairingChannel = {
    start(): Promise<unknown>
    pair(request: SealedPairRequest): Promise<unknown>
    approvalStatus(approvalId: string): Promise<unknown>
}

const DEFAULT_POLL_INTERVAL_MS = 2_000
const APPROVAL_EXPIRY_GRACE_MS = 30_000

export function pairingStartRefusal(error: LocalPairingError): ApiError {
    switch (error.code) {
        case 'wrong_home':
            return new ApiError(
                WRONG_HOME_ERROR_CODE,
                'This Controller belongs to a different Home'
            )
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
            'The Controller sent a Recovery Key this phone or browser couldn’t read'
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
                    'Someone in the Home denied this request'
                )
            case 'expired':
                throw new ApiError(
                    APPROVAL_EXPIRED_ERROR_CODE,
                    'Nobody approved this request in time'
                )
            case 'pending': {
                const next = Date.parse(status.expiresAt)
                if (!Number.isNaN(next)) {
                    deadline = next + APPROVAL_EXPIRY_GRACE_MS
                }
                if (Date.now() > deadline) {
                    throw new ApiError(
                        APPROVAL_EXPIRED_ERROR_CODE,
                        'Nobody approved this request in time'
                    )
                }
            }
        }
    }
}
