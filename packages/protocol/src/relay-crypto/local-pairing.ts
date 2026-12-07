import { z } from 'zod'

import {
    b64urlDecode,
    b64urlDecodeLength,
    b64urlEncode,
    equalBytes,
    lvCat,
    lvSplit,
    utf8Decode,
    utf8Encode,
} from './bytes.ts'
import { deriveControllerId } from './controller-id.ts'
import {
    acceptableEncryptionKey,
    HpkeError,
    setupBaseReceiver,
    setupBaseSender,
} from './hpke.ts'
import { FIRST_OWNER_EXPORT } from './recovery-key.ts'
import {
    acceptableSigningKey,
    type Ed25519Signer,
    ed25519Verify,
} from './signing.ts'

export const PAIRING_START_LABEL = utf8Encode('nemu-pairing-start-v1')
export const PAIR_REQUEST_INFO = utf8Encode('nemu-pair-request-v1')
export const PAIR_REQUEST_PAYLOAD_LABEL = utf8Encode(
    'nemu-pair-request-payload-v1'
)
export const PAIR_PROOF_LABEL = utf8Encode('nemu-pair-proof-v1')
export const RECOVERY_TOKEN_INFO = utf8Encode('nemu-recovery-token-v1')
export const RECOVERY_TOKEN_LABEL = utf8Encode('nemu-recovery-token-payload-v1')
export const RESTORE_KEY_INFO = utf8Encode('nemu-restore-key-v1')
export const RESTORE_KEY_LABEL = utf8Encode('nemu-restore-key-payload-v1')
const RESTORE_BACKUP_KEY = utf8Encode('backupKey')
const RESTORE_RECOVERY_KEY = utf8Encode('recoveryKey')
const MAX_RECOVERY_KEY_BYTES = 256

export const PAIRING_NONCE_LENGTH = 32
const MAX_ID_BYTES = 256
export const MAX_PAIRING_LABEL_BYTES = 256
export const MAX_PAIRING_TOKEN_BYTES = 16_384

export type LocalPairingErrorCode =
    | 'malformed'
    | 'wrong_home'
    | 'controller_id_mismatch'
    | 'bad_signature'
    | 'wrong_run'
    | 'decrypt_failed'
    | 'weak_key'

export class LocalPairingError extends Error {
    readonly code: LocalPairingErrorCode

    constructor(code: LocalPairingErrorCode) {
        super(code)
        this.name = 'LocalPairingError'
        this.code = code
    }
}

const id = z
    .string()
    .min(1)
    .refine((value) => utf8Encode(value).length <= MAX_ID_BYTES)

export type PairingStart = {
    runId: string
    controllerId: string
    nonce: Uint8Array
    signingKey: Uint8Array
    encryptionKey: Uint8Array
}

export const signedPairingStartSchema = z.strictObject({
    runId: id,
    controllerId: id,
    nonce: z.string(),
    signingKey: z.string(),
    encryptionKey: z.string(),
    signature: z.string(),
})
export type SignedPairingStart = z.infer<typeof signedPairingStartSchema>

export function pairingStartMessage(start: PairingStart): Uint8Array {
    return lvCat(
        PAIRING_START_LABEL,
        utf8Encode(start.runId),
        utf8Encode(start.controllerId),
        start.nonce,
        start.signingKey,
        start.encryptionKey
    )
}

export async function signPairingStart(
    controllerSigner: Ed25519Signer,
    start: PairingStart
): Promise<SignedPairingStart> {
    const signature = await controllerSigner.sign(pairingStartMessage(start))
    return {
        runId: start.runId,
        controllerId: start.controllerId,
        nonce: b64urlEncode(start.nonce),
        signingKey: b64urlEncode(start.signingKey),
        encryptionKey: b64urlEncode(start.encryptionKey),
        signature: b64urlEncode(signature),
    }
}

export type PairingStartExpectation = {
    controllerId: string
}

export function verifyPairingStart(
    signed: unknown,
    expected: PairingStartExpectation
): PairingStart {
    const parsed = signedPairingStartSchema.safeParse(signed)
    if (!parsed.success) throw new LocalPairingError('malformed')
    const wire = parsed.data
    const nonce = b64urlDecodeLength(wire.nonce, PAIRING_NONCE_LENGTH)
    const signingKey = b64urlDecodeLength(wire.signingKey, 32)
    const encryptionKey = b64urlDecodeLength(wire.encryptionKey, 32)
    const signature = b64urlDecodeLength(wire.signature, 64)
    if (
        nonce === null ||
        signingKey === null ||
        encryptionKey === null ||
        signature === null
    ) {
        throw new LocalPairingError('malformed')
    }
    if (wire.controllerId !== expected.controllerId) {
        throw new LocalPairingError('wrong_home')
    }
    if (deriveControllerId(signingKey) !== expected.controllerId) {
        throw new LocalPairingError('controller_id_mismatch')
    }
    if (!acceptableEncryptionKey(encryptionKey)) {
        throw new LocalPairingError('malformed')
    }
    const start: PairingStart = {
        runId: wire.runId,
        controllerId: wire.controllerId,
        nonce,
        signingKey,
        encryptionKey,
    }
    if (!ed25519Verify(signingKey, pairingStartMessage(start), signature)) {
        throw new LocalPairingError('bad_signature')
    }
    return start
}

export type PairRequest = {
    pairingToken: string
    signingKey: Uint8Array
    encryptionKey: Uint8Array
    label: string
}

export const sealedPairRequestSchema = z.strictObject({
    runId: id,
    enc: z.string(),
    ciphertext: z.string(),
})
export type SealedPairRequest = z.infer<typeof sealedPairRequestSchema>

export function pairProofMessage(
    start: PairingStart,
    request: PairRequest
): Uint8Array {
    return lvCat(
        PAIR_PROOF_LABEL,
        pairingStartMessage(start),
        request.signingKey,
        request.encryptionKey,
        utf8Encode(request.label),
        utf8Encode(request.pairingToken)
    )
}

export function encodePairRequestPayload(
    start: PairingStart,
    request: PairRequest,
    proof: Uint8Array
): Uint8Array {
    return lvCat(
        PAIR_REQUEST_PAYLOAD_LABEL,
        start.nonce,
        utf8Encode(request.pairingToken),
        request.signingKey,
        request.encryptionKey,
        utf8Encode(request.label),
        proof
    )
}

function inBounds(request: PairRequest): boolean {
    const token = utf8Encode(request.pairingToken).length
    const label = utf8Encode(request.label).length
    return (
        token > 0 &&
        token <= MAX_PAIRING_TOKEN_BYTES &&
        label > 0 &&
        label <= MAX_PAIRING_LABEL_BYTES
    )
}

export type SealPairRequestInput = {
    start: PairingStart
    request: PairRequest
    accessClientSigner: Ed25519Signer // gitleaks:allow (a type, not a secret)
    ikmE?: Uint8Array
}

export async function sealPairRequest(
    input: SealPairRequestInput
): Promise<SealedPairRequest> {
    return (await sealPairRequestKeepingReplyKey(input)).sealed
}

export async function sealPairRequestKeepingReplyKey(
    input: SealPairRequestInput
): Promise<{ sealed: SealedPairRequest; replyKey: Uint8Array }> {
    const { start, request } = input
    if (!inBounds(request)) throw new LocalPairingError('malformed')
    const proof = await input.accessClientSigner.sign(
        pairProofMessage(start, request)
    )
    return sealPayload(
        start,
        encodePairRequestPayload(start, request, proof),
        input.ikmE
    )
}

export function sealPairRequestPayload(
    start: PairingStart,
    payload: Uint8Array,
    ikmE?: Uint8Array
): SealedPairRequest {
    return sealPayload(start, payload, ikmE).sealed
}

function sealPayload(
    start: PairingStart,
    payload: Uint8Array,
    ikmE?: Uint8Array
): { sealed: SealedPairRequest; replyKey: Uint8Array } {
    let sender: ReturnType<typeof setupBaseSender>
    try {
        sender = setupBaseSender(start.encryptionKey, PAIR_REQUEST_INFO, ikmE)
    } catch (error) {
        if (error instanceof HpkeError) throw new LocalPairingError('malformed')
        throw error
    }
    const ciphertext = sender.context.seal(pairingStartMessage(start), payload)
    return {
        sealed: {
            runId: start.runId,
            enc: b64urlEncode(sender.enc),
            ciphertext: b64urlEncode(ciphertext),
        },
        replyKey: sender.context.export(FIRST_OWNER_EXPORT, 32),
    }
}

export function openPairRequest(
    sealed: unknown,
    start: PairingStart,
    controllerEncryptionSecret: Uint8Array
): PairRequest {
    return openPairRequestKeepingReplyKey(
        sealed,
        start,
        controllerEncryptionSecret
    ).request
}

export function openPairRequestKeepingReplyKey(
    sealed: unknown,
    start: PairingStart,
    controllerEncryptionSecret: Uint8Array
): { request: PairRequest; replyKey: Uint8Array } {
    const parsed = sealedPairRequestSchema.safeParse(sealed)
    if (!parsed.success) throw new LocalPairingError('malformed')
    if (parsed.data.runId !== start.runId) {
        throw new LocalPairingError('wrong_run')
    }
    const enc = b64urlDecodeLength(parsed.data.enc, 32)
    const ciphertext = b64urlDecode(parsed.data.ciphertext)
    if (enc === null || ciphertext === null) {
        throw new LocalPairingError('malformed')
    }
    let payload: Uint8Array
    let replyKey: Uint8Array
    try {
        const context = setupBaseReceiver(
            enc,
            controllerEncryptionSecret,
            PAIR_REQUEST_INFO
        )
        payload = context.open(pairingStartMessage(start), ciphertext)
        replyKey = context.export(FIRST_OWNER_EXPORT, 32)
    } catch (error) {
        if (error instanceof HpkeError) {
            throw new LocalPairingError('decrypt_failed')
        }
        throw error
    }
    const parts = lvSplit(payload)
    if (parts?.length !== 7) throw new LocalPairingError('malformed')
    const [label, nonce, token, signingKey, encryptionKey, name, proof] =
        parts as [
            Uint8Array,
            Uint8Array,
            Uint8Array,
            Uint8Array,
            Uint8Array,
            Uint8Array,
            Uint8Array,
        ]
    const pairingToken = utf8Decode(token)
    const clientLabel = utf8Decode(name)
    if (
        !equalBytes(label, PAIR_REQUEST_PAYLOAD_LABEL) ||
        nonce.length !== PAIRING_NONCE_LENGTH ||
        signingKey.length !== 32 ||
        encryptionKey.length !== 32 ||
        proof.length !== 64 ||
        pairingToken === null ||
        clientLabel === null
    ) {
        throw new LocalPairingError('malformed')
    }
    const request: PairRequest = {
        pairingToken,
        signingKey: signingKey.slice(),
        encryptionKey: encryptionKey.slice(),
        label: clientLabel,
    }
    if (!inBounds(request)) throw new LocalPairingError('malformed')
    if (!equalBytes(nonce, start.nonce)) {
        throw new LocalPairingError('wrong_run')
    }
    if (
        !acceptableSigningKey(request.signingKey) ||
        !acceptableEncryptionKey(request.encryptionKey)
    ) {
        throw new LocalPairingError('weak_key')
    }
    if (
        !ed25519Verify(
            request.signingKey,
            pairProofMessage(start, request),
            proof
        )
    ) {
        throw new LocalPairingError('bad_signature')
    }
    return { request, replyKey }
}

export const sealedRecoveryTokenSchema = z.strictObject({
    enc: z.string(),
    ciphertext: z.string(),
})
export type SealedRecoveryToken = z.infer<typeof sealedRecoveryTokenSchema>

export function sealRecoveryToken(
    start: PairingStart,
    pairingToken: string,
    ikmE?: Uint8Array
): SealedRecoveryToken {
    const token = utf8Encode(pairingToken)
    if (token.length === 0 || token.length > MAX_PAIRING_TOKEN_BYTES) {
        throw new LocalPairingError('malformed')
    }
    let sender: ReturnType<typeof setupBaseSender>
    try {
        sender = setupBaseSender(start.encryptionKey, RECOVERY_TOKEN_INFO, ikmE)
    } catch (error) {
        if (error instanceof HpkeError) throw new LocalPairingError('malformed')
        throw error
    }
    const ciphertext = sender.context.seal(
        pairingStartMessage(start),
        lvCat(RECOVERY_TOKEN_LABEL, start.nonce, token)
    )
    return {
        enc: b64urlEncode(sender.enc),
        ciphertext: b64urlEncode(ciphertext),
    }
}

export function openRecoveryToken(
    sealed: unknown,
    start: PairingStart,
    controllerEncryptionSecret: Uint8Array
): string {
    const parsed = sealedRecoveryTokenSchema.safeParse(sealed)
    if (!parsed.success) throw new LocalPairingError('malformed')
    const enc = b64urlDecodeLength(parsed.data.enc, 32)
    const ciphertext = b64urlDecode(parsed.data.ciphertext)
    if (enc === null || ciphertext === null) {
        throw new LocalPairingError('malformed')
    }
    let payload: Uint8Array
    try {
        payload = setupBaseReceiver(
            enc,
            controllerEncryptionSecret,
            RECOVERY_TOKEN_INFO
        ).open(pairingStartMessage(start), ciphertext)
    } catch (error) {
        if (error instanceof HpkeError) {
            throw new LocalPairingError('decrypt_failed')
        }
        throw error
    }
    const parts = lvSplit(payload)
    if (parts?.length !== 3) throw new LocalPairingError('malformed')
    const [label, nonce, token] = parts as [Uint8Array, Uint8Array, Uint8Array]
    const pairingToken = utf8Decode(token)
    if (
        !equalBytes(label, RECOVERY_TOKEN_LABEL) ||
        token.length > MAX_PAIRING_TOKEN_BYTES ||
        pairingToken === null
    ) {
        throw new LocalPairingError('malformed')
    }
    if (!equalBytes(nonce, start.nonce)) {
        throw new LocalPairingError('wrong_run')
    }
    return pairingToken
}

export type RestoreKey = { backupKey: Uint8Array } | { recoveryKey: string }

export const sealedRestoreKeySchema = z.strictObject({
    enc: z.string(),
    ciphertext: z.string(),
})
export type SealedRestoreKey = z.infer<typeof sealedRestoreKeySchema>

export function sealRestoreKey(
    start: PairingStart,
    key: RestoreKey,
    ikmE?: Uint8Array
): SealedRestoreKey {
    const [kind, bytes] =
        'backupKey' in key
            ? [RESTORE_BACKUP_KEY, key.backupKey]
            : [RESTORE_RECOVERY_KEY, utf8Encode(key.recoveryKey)]
    if (
        ('backupKey' in key && bytes.length !== 32) ||
        bytes.length > MAX_RECOVERY_KEY_BYTES
    ) {
        throw new LocalPairingError('malformed')
    }
    let sender: ReturnType<typeof setupBaseSender>
    try {
        sender = setupBaseSender(start.encryptionKey, RESTORE_KEY_INFO, ikmE)
    } catch (error) {
        if (error instanceof HpkeError) throw new LocalPairingError('malformed')
        throw error
    }
    const ciphertext = sender.context.seal(
        pairingStartMessage(start),
        lvCat(RESTORE_KEY_LABEL, start.nonce, kind, bytes)
    )
    return {
        enc: b64urlEncode(sender.enc),
        ciphertext: b64urlEncode(ciphertext),
    }
}

export function openRestoreKey(
    sealed: unknown,
    start: PairingStart,
    controllerEncryptionSecret: Uint8Array
): RestoreKey {
    const parsed = sealedRestoreKeySchema.safeParse(sealed)
    if (!parsed.success) throw new LocalPairingError('malformed')
    const enc = b64urlDecodeLength(parsed.data.enc, 32)
    const ciphertext = b64urlDecode(parsed.data.ciphertext)
    if (enc === null || ciphertext === null) {
        throw new LocalPairingError('malformed')
    }
    let payload: Uint8Array
    try {
        payload = setupBaseReceiver(
            enc,
            controllerEncryptionSecret,
            RESTORE_KEY_INFO
        ).open(pairingStartMessage(start), ciphertext)
    } catch (error) {
        if (error instanceof HpkeError) {
            throw new LocalPairingError('decrypt_failed')
        }
        throw error
    }
    const parts = lvSplit(payload)
    if (parts?.length !== 4) throw new LocalPairingError('malformed')
    const [label, nonce, kind, key] = parts as [
        Uint8Array,
        Uint8Array,
        Uint8Array,
        Uint8Array,
    ]
    if (!equalBytes(label, RESTORE_KEY_LABEL)) {
        throw new LocalPairingError('malformed')
    }
    if (!equalBytes(nonce, start.nonce)) {
        throw new LocalPairingError('wrong_run')
    }
    if (equalBytes(kind, RESTORE_BACKUP_KEY) && key.length === 32) {
        return { backupKey: key }
    }
    const typed = utf8Decode(key)
    if (
        equalBytes(kind, RESTORE_RECOVERY_KEY) &&
        key.length <= MAX_RECOVERY_KEY_BYTES &&
        typed !== null
    ) {
        return { recoveryKey: typed }
    }
    throw new LocalPairingError('malformed')
}
