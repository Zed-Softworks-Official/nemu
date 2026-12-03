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

/** A Controller as its identity key vouches for it. */
export type ControllerIdentity = {
    controllerId: string
    /** Ed25519 public key. */
    identityKey: Uint8Array
}

/** A Controller and the X25519 encryption key it signs. */
export type ControllerKeys = ControllerIdentity & {
    encryptionKey: Uint8Array
}

/** The bytes the Controller signs. */
export function controllerEncryptionKeyMessage(
    controller: ControllerKeys
): Uint8Array {
    return lvCat(
        CONTROLLER_ENCRYPTION_KEY_LABEL,
        utf8Encode(controller.controllerId),
        controller.identityKey,
        controller.encryptionKey
    )
}

export async function signControllerEncryptionKey(
    controllerSigner: Ed25519Signer,
    controller: ControllerKeys
): Promise<SignedControllerEncryptionKey> {
    const signature = await controllerSigner.sign(
        controllerEncryptionKeyMessage(controller)
    )
    return {
        controllerEncryptionKey: b64urlEncode(controller.encryptionKey),
        controllerEncryptionKeySignature: b64urlEncode(signature),
    }
}

/**
 * Returns the encryption key when the Controller's identity key signed it
 * for its Controller ID. The caller checks that the Controller ID derives
 * from the identity key. Throws a `ControllerEncryptionKeyError`.
 */
export function verifyControllerEncryptionKey(
    signed: SignedControllerEncryptionKey,
    controller: ControllerIdentity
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
    const message = controllerEncryptionKeyMessage({
        ...controller,
        encryptionKey,
    })
    if (!ed25519Verify(controller.identityKey, message, signature)) {
        throw new ControllerEncryptionKeyError('bad_signature')
    }
    return encryptionKey
}
