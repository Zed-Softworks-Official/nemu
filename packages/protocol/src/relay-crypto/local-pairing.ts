// Local pairing without a Pairing code (ADR-0039, NEM-159). Twin of Core's
// `relay_crypto::local_pairing`; both are checked against the shared wire
// vectors.
//
// 1. Start. The Controller answers a new run with a signed start: the run
//    ID, a fresh 32-byte nonce, its `controllerId`, its Ed25519 identity key
//    and its X25519 encryption key, signed by the identity key over
//
//        start = lv_cat("nemu-pairing-start-v1", runId, controllerId, nonce,
//                       identityKey, encryptionKey)
//
//    The Access Client requires the identity key to equal the one Convex
//    holds for that `controllerId`, then verifies the signature (strict
//    Ed25519). Nothing secret leaves the client before both checks pass.
//
// 2. Pair. The Access Client HPKE-seals its pair request to the Controller's
//    encryption key, with the relay-crypto suite, HPKE info
//    "nemu-pair-request-v1" and the start transcript as associated data, so
//    the ciphertext opens only for this run of this Controller. The
//    plaintext is
//
//        lv_cat("nemu-pair-request-payload-v1", nonce, sessionToken,
//               signingKey, encryptionKey, label, proof)
//
//    where `proof` is the Access Client's Ed25519 signature, by the new
//    `signingKey`, over
//
//        lv_cat("nemu-pair-proof-v1", start, signingKey, encryptionKey,
//               label, sessionToken)
//
//    It proves the client holds the key it asks the Controller to bind, for
//    this run. Each label names one message and nothing else signs or seals
//    under it, so no signature or ciphertext can stand in for another.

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
import {
    acceptableEncryptionKey,
    HpkeError,
    setupBaseReceiver,
    setupBaseSender,
} from './hpke.ts'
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

/** A run's nonce is this many bytes. */
export const PAIRING_NONCE_LENGTH = 32
const MAX_ID_BYTES = 256
/** An Access Client label, as UTF-8. */
export const MAX_PAIRING_LABEL_BYTES = 256
/** A Clerk session token, as UTF-8. */
export const MAX_SESSION_TOKEN_BYTES = 16_384

export type LocalPairingErrorCode =
    /** Not the shape of the message, or a field out of bounds. */
    | 'malformed'
    /** The start names another Controller than the one the client chose. */
    | 'wrong_home'
    /** Convex has no registration for the Controller. */
    | 'controller_unregistered'
    /** The Controller's identity key is not the one Convex holds. */
    | 'controller_key_mismatch'
    /** A signature did not verify. */
    | 'bad_signature'
    /** The request belongs to another run. */
    | 'wrong_run'
    /** The request did not open under this run's key and transcript. */
    | 'decrypt_failed'
    /** The Access Client sent a key Core never binds. */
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

// ---------------------------------------------------------------------------
// Signed start

export type PairingStart = {
    runId: string
    controllerId: string
    nonce: Uint8Array
    /** The Controller's Ed25519 identity key. */
    signingKey: Uint8Array
    /** The Controller's X25519 encryption key. */
    encryptionKey: Uint8Array
}

/** `POST /api/pairing/runs`: the Controller's signed start. Base64url bytes. */
export const signedPairingStartSchema = z.strictObject({
    runId: id,
    controllerId: id,
    nonce: z.string(),
    signingKey: z.string(),
    encryptionKey: z.string(),
    signature: z.string(),
})
export type SignedPairingStart = z.infer<typeof signedPairingStartSchema>

/** The start transcript: what the Controller signs, and the request's AAD. */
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
    /** The Controller the client chose: from its Invitation, Membership or a claim. */
    controllerId: string
    /**
     * The identity key Convex's `controllers.getByControllerId` returned for
     * it, or `null` when Convex has no record of the Controller.
     */
    registeredSigningKey: Uint8Array | null
}

/**
 * Checks an untrusted start against the Controller the client chose and the
 * key Convex holds for it, then the signature. Throws `LocalPairingError`.
 */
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
    if (expected.registeredSigningKey === null) {
        throw new LocalPairingError('controller_unregistered')
    }
    if (!equalBytes(signingKey, expected.registeredSigningKey)) {
        throw new LocalPairingError('controller_key_mismatch')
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

// ---------------------------------------------------------------------------
// Sealed pair request

/** What the Access Client asks the Controller to bind. */
export type PairRequest = {
    /** The Clerk session token; the Controller takes the Account from it. */
    sessionToken: string
    /** The new Access Client's Ed25519 key. */
    signingKey: Uint8Array
    /** The new Access Client's X25519 key. */
    encryptionKey: Uint8Array
    label: string
}

/** `POST /api/pairing/runs/{runId}/pair`. Base64url bytes. */
export const sealedPairRequestSchema = z.strictObject({
    runId: id,
    enc: z.string(),
    ciphertext: z.string(),
})
export type SealedPairRequest = z.infer<typeof sealedPairRequestSchema>

/** The bytes the Access Client signs with its new key. */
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
        utf8Encode(request.sessionToken)
    )
}

/** The plaintext the Access Client seals. */
export function encodePairRequestPayload(
    start: PairingStart,
    request: PairRequest,
    proof: Uint8Array
): Uint8Array {
    return lvCat(
        PAIR_REQUEST_PAYLOAD_LABEL,
        start.nonce,
        utf8Encode(request.sessionToken),
        request.signingKey,
        request.encryptionKey,
        utf8Encode(request.label),
        proof
    )
}

function inBounds(request: PairRequest): boolean {
    const token = utf8Encode(request.sessionToken).length
    const label = utf8Encode(request.label).length
    return (
        token > 0 &&
        token <= MAX_SESSION_TOKEN_BYTES &&
        label > 0 &&
        label <= MAX_PAIRING_LABEL_BYTES
    )
}

export type SealPairRequestInput = {
    /** A start that `verifyPairingStart` returned. */
    start: PairingStart
    request: PairRequest
    /** Signs with `request.signingKey`'s secret. */
    accessClientSigner: Ed25519Signer // gitleaks:allow (a type, not a secret)
    /** Derives the HPKE ephemeral key; wire vectors only. */
    ikmE?: Uint8Array
}

export async function sealPairRequest(
    input: SealPairRequestInput
): Promise<SealedPairRequest> {
    const { start, request } = input
    if (!inBounds(request)) throw new LocalPairingError('malformed')
    const proof = await input.accessClientSigner.sign(
        pairProofMessage(start, request)
    )
    return sealPairRequestPayload(
        start,
        encodePairRequestPayload(start, request, proof),
        input.ikmE
    )
}

/**
 * Seals any payload bytes for this run. `sealPairRequest` is the only real
 * caller; the wire vectors use it to build malformed requests.
 */
export function sealPairRequestPayload(
    start: PairingStart,
    payload: Uint8Array,
    ikmE?: Uint8Array
): SealedPairRequest {
    let sender: ReturnType<typeof setupBaseSender>
    try {
        sender = setupBaseSender(start.encryptionKey, PAIR_REQUEST_INFO, ikmE)
    } catch (error) {
        if (error instanceof HpkeError) throw new LocalPairingError('malformed')
        throw error
    }
    const ciphertext = sender.context.seal(pairingStartMessage(start), payload)
    return {
        runId: start.runId,
        enc: b64urlEncode(sender.enc),
        ciphertext: b64urlEncode(ciphertext),
    }
}

/**
 * The Controller's side: opens an untrusted request against the run it
 * started and checks the Access Client's proof. Core does this in Rust;
 * this twin keeps the vectors honest. Throws `LocalPairingError`.
 */
export function openPairRequest(
    sealed: unknown,
    start: PairingStart,
    controllerEncryptionSecret: Uint8Array
): PairRequest {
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
    try {
        payload = setupBaseReceiver(
            enc,
            controllerEncryptionSecret,
            PAIR_REQUEST_INFO
        ).open(pairingStartMessage(start), ciphertext)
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
    const sessionToken = utf8Decode(token)
    const clientLabel = utf8Decode(name)
    if (
        !equalBytes(label, PAIR_REQUEST_PAYLOAD_LABEL) ||
        nonce.length !== PAIRING_NONCE_LENGTH ||
        signingKey.length !== 32 ||
        encryptionKey.length !== 32 ||
        proof.length !== 64 ||
        sessionToken === null ||
        clientLabel === null
    ) {
        throw new LocalPairingError('malformed')
    }
    const request: PairRequest = {
        sessionToken,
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
    return request
}
