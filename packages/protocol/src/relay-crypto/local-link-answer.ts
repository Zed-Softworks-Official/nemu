// The Controller's signed answer to a browser's Local link offer (ADR-0044).
// The browser posts a WebRTC offer for a Controller ID to the Convex setup
// mailbox; Core answers it and signs the answer with its Ed25519 identity
// key. The signature binds the Controller ID, the key, the browser's offer,
// the whole answer SDP and its DTLS fingerprint, so neither Convex nor anyone
// on the network can swap the answer or point the browser at another peer.
// The browser trusts the data channel only after `verifyLocalLinkAnswer`
// accepts the answer for the Controller ID it expected (ADR-0041). Twin of
// Core's `relay_crypto::local_link_answer`.
//
// Core also vouches for the Updater's answer to an Updater link with the
// same key. Each peer's answer is signed under its own label, so an answer
// for one can never open a link to the other.

import { z } from 'zod'

import { b64urlDecodeLength, b64urlEncode, lvCat, utf8Encode } from './bytes.ts'
import { deriveControllerId } from './controller-id.ts'
import { type Ed25519Signer, ed25519Verify } from './signing.ts'

export const LOCAL_LINK_ANSWER_LABEL = utf8Encode('nemu-local-link-answer-v1')
export const UPDATER_LINK_ANSWER_LABEL = utf8Encode(
    'nemu-updater-link-answer-v1'
)

/** Who answered: Core itself, or the Updater, which Core vouches for. */
export type LocalLinkPeer = 'core' | 'updater'

const LABELS: Record<LocalLinkPeer, Uint8Array> = {
    core: LOCAL_LINK_ANSWER_LABEL,
    updater: UPDATER_LINK_ANSWER_LABEL,
}

export type LocalLinkAnswer = {
    peer: LocalLinkPeer
    controllerId: string
    /** The Ed25519 Controller identity key the Controller ID derives from. */
    publicKey: Uint8Array
    /** The browser's offer SDP, exactly as it posted it. */
    offer: string
    /** The Controller's answer SDP. */
    answer: string
    /** The answer's `a=fingerprint` value, such as `sha-256 AB:CD:…`. */
    fingerprint: string
}

export const signedLocalLinkAnswerSchema = z.strictObject({
    controllerId: z.string(),
    publicKey: z.string(),
    answer: z.string(),
    fingerprint: z.string(),
    signature: z.string(),
})
export type SignedLocalLinkAnswer = z.infer<typeof signedLocalLinkAnswerSchema>

export type LocalLinkAnswerRejection =
    | 'malformed'
    | 'wrong_controller'
    | 'wrong_key'
    | 'bad_signature'
    | 'fingerprint_mismatch'

export class LocalLinkAnswerError extends Error {
    readonly code: LocalLinkAnswerRejection

    constructor(code: LocalLinkAnswerRejection) {
        super(code)
        this.name = 'LocalLinkAnswerError'
        this.code = code
    }
}

/** The bytes the Controller signs. */
export function localLinkAnswerMessage(answer: LocalLinkAnswer): Uint8Array {
    return lvCat(
        LABELS[answer.peer],
        utf8Encode(answer.controllerId),
        answer.publicKey,
        utf8Encode(answer.offer),
        utf8Encode(answer.answer),
        utf8Encode(answer.fingerprint)
    )
}

export async function signLocalLinkAnswer(
    controllerSigner: Ed25519Signer,
    answer: LocalLinkAnswer
): Promise<SignedLocalLinkAnswer> {
    const signature = await controllerSigner.sign(
        localLinkAnswerMessage(answer)
    )
    return {
        controllerId: answer.controllerId,
        publicKey: b64urlEncode(answer.publicKey),
        answer: answer.answer,
        fingerprint: answer.fingerprint,
        signature: b64urlEncode(signature),
    }
}

/** Every `a=fingerprint:` value in an SDP. */
function fingerprints(sdp: string): string[] {
    return sdp
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('a=fingerprint:'))
        .map((line) => line.slice('a=fingerprint:'.length))
}

/**
 * Verifies an untrusted signed answer from the setup mailbox, or Core's
 * vouching for the Updater's: it must come from the key that the expected
 * Controller ID derives from, be signed for the expected peer, answer this
 * browser's `offer`, and carry the signed DTLS fingerprint and no other.
 * Returns the answer SDP to hand to `setRemoteDescription`. Throws a
 * `LocalLinkAnswerError`.
 */
export function verifyLocalLinkAnswer(
    signed: unknown,
    expected: { peer: LocalLinkPeer; controllerId: string; offer: string }
): { answer: string; fingerprint: string } {
    const parsed = signedLocalLinkAnswerSchema.safeParse(signed)
    if (!parsed.success) throw new LocalLinkAnswerError('malformed')
    const publicKey = b64urlDecodeLength(parsed.data.publicKey, 32)
    const signature = b64urlDecodeLength(parsed.data.signature, 64)
    if (publicKey === null || signature === null) {
        throw new LocalLinkAnswerError('malformed')
    }
    const { controllerId, answer, fingerprint } = parsed.data
    if (controllerId !== expected.controllerId) {
        throw new LocalLinkAnswerError('wrong_controller')
    }
    if (deriveControllerId(publicKey) !== expected.controllerId) {
        throw new LocalLinkAnswerError('wrong_key')
    }
    const message = localLinkAnswerMessage({
        peer: expected.peer,
        controllerId,
        publicKey,
        offer: expected.offer,
        answer,
        fingerprint,
    })
    if (!ed25519Verify(publicKey, message, signature)) {
        throw new LocalLinkAnswerError('bad_signature')
    }
    const offered = fingerprints(answer)
    if (
        offered.length === 0 ||
        offered.some((value) => value !== fingerprint)
    ) {
        throw new LocalLinkAnswerError('fingerprint_mismatch')
    }
    return { answer, fingerprint }
}
