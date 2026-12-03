// The Controller's X25519 encryption key, signed by its Ed25519 identity key
// (ADR-0046, NEM-379). A Channel handoff reply reaches the new dashboard
// through the approving dashboard; this signature lets the new dashboard
// check the encryption key against the identity key its Controller ID
// derives from (ADR-0041), rather than take it on the approver's word.
// Twin of Core's `relay_crypto::controller_encryption_key`.

import { b64urlDecodeLength, b64urlEncode, lvCat, utf8Encode } from './bytes.ts'
import { acceptableEncryptionKey } from './hpke.ts'
import { type Ed25519Signer, ed25519Verify } from './signing.ts'

export const CONTROLLER_ENCRYPTION_KEY_LABEL = utf8Encode(
    'nemu-controller-encryption-key-v1'
)

/** The encryption key and its signature, base64url, as a reply carries them. */
export type SignedControllerEncryptionKey = {
    controllerEncryptionKey: string
    controllerEncryptionKeySignature: string
}

export type ControllerEncryptionKeyRejection = 'malformed' | 'bad_signature'

export class ControllerEncryptionKeyError extends Error {
    readonly code: ControllerEncryptionKeyRejection

    constructor(code: ControllerEncryptionKeyRejection) {
        super(code)
        this.name = 'ControllerEncryptionKeyError'
        this.code = code
    }
}

/** The bytes the Controller signs. */
export function controllerEncryptionKeyMessage(
    controllerId: string,
    identityKey: Uint8Array,
    encryptionKey: Uint8Array
): Uint8Array {
    return lvCat(
        CONTROLLER_ENCRYPTION_KEY_LABEL,
        utf8Encode(controllerId),
        identityKey,
        encryptionKey
    )
}

export async function signControllerEncryptionKey(
    controllerSigner: Ed25519Signer,
    controller: {
        controllerId: string
        identityKey: Uint8Array
        encryptionKey: Uint8Array
    }
): Promise<SignedControllerEncryptionKey> {
    const signature = await controllerSigner.sign(
        controllerEncryptionKeyMessage(
            controller.controllerId,
            controller.identityKey,
            controller.encryptionKey
        )
    )
    return {
        controllerEncryptionKey: b64urlEncode(controller.encryptionKey),
        controllerEncryptionKeySignature: b64urlEncode(signature),
    }
}

/**
 * Returns the encryption key when `identityKey` signed it for
 * `controllerId`. The caller checks that the Controller ID derives from
 * `identityKey`. Throws a `ControllerEncryptionKeyError`.
 */
export function verifyControllerEncryptionKey(
    signed: SignedControllerEncryptionKey,
    controllerId: string,
    identityKey: Uint8Array
): Uint8Array {
    const encryptionKey = b64urlDecodeLength(signed.controllerEncryptionKey, 32)
    const signature = b64urlDecodeLength(
        signed.controllerEncryptionKeySignature,
        64
    )
    if (
        encryptionKey === null ||
        signature === null ||
        !acceptableEncryptionKey(encryptionKey)
    ) {
        throw new ControllerEncryptionKeyError('malformed')
    }
    const message = controllerEncryptionKeyMessage(
        controllerId,
        identityKey,
        encryptionKey
    )
    if (!ed25519Verify(identityKey, message, signature)) {
        throw new ControllerEncryptionKeyError('bad_signature')
    }
    return encryptionKey
}
