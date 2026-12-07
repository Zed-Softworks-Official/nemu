import { b64urlDecodeLength, b64urlEncode, lvCat, utf8Encode } from './bytes.ts'
import { acceptableEncryptionKey } from './hpke.ts'
import { type Ed25519Signer, ed25519Verify } from './signing.ts'

export const CONTROLLER_ENCRYPTION_KEY_LABEL = utf8Encode(
    'nemu-controller-encryption-key-v1'
)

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

export type ControllerIdentity = {
    controllerId: string
    identityKey: Uint8Array
}

export type ControllerKeys = ControllerIdentity & {
    encryptionKey: Uint8Array
}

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
