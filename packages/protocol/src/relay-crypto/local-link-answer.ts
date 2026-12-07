import { z } from 'zod'

import { b64urlDecodeLength, b64urlEncode, lvCat, utf8Encode } from './bytes.ts'
import { deriveControllerId } from './controller-id.ts'
import { type Ed25519Signer, ed25519Verify } from './signing.ts'

export const LOCAL_LINK_ANSWER_LABEL = utf8Encode('nemu-local-link-answer-v1')
export const UPDATER_LINK_ANSWER_LABEL = utf8Encode(
    'nemu-updater-link-answer-v1'
)

export type LocalLinkPeer = 'core' | 'updater'

const LABELS: Record<LocalLinkPeer, Uint8Array> = {
    core: LOCAL_LINK_ANSWER_LABEL,
    updater: UPDATER_LINK_ANSWER_LABEL,
}

export type LocalLinkAnswer = {
    peer: LocalLinkPeer
    controllerId: string
    publicKey: Uint8Array
    offer: string
    answer: string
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

function fingerprints(sdp: string): string[] {
    return sdp
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('a=fingerprint:'))
        .map((line) => line.slice('a=fingerprint:'.length))
}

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
