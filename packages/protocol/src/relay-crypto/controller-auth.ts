import { lvCat, utf8Encode } from './bytes.ts'
import { type Ed25519Signer, ed25519Verify } from './signing.ts'

export const CONTROLLER_REGISTER_LABEL = utf8Encode(
    'nemu-controller-register-v2'
)
export const CONTROLLER_SESSION_LABEL = utf8Encode('nemu-controller-session-v1')

export const CONTROLLER_NONCE_LENGTH = 32

export type ControllerRegistration = {
    controllerId: string
    publicKey: Uint8Array
    name: string
    nonce: Uint8Array
}

export type ControllerSessionChallenge = {
    controllerId: string
    nonce: Uint8Array
}

export function controllerRegistrationMessage(
    registration: ControllerRegistration
): Uint8Array {
    return lvCat(
        CONTROLLER_REGISTER_LABEL,
        utf8Encode(registration.controllerId),
        registration.publicKey,
        utf8Encode(registration.name),
        registration.nonce
    )
}

export function controllerSessionMessage(
    challenge: ControllerSessionChallenge
): Uint8Array {
    return lvCat(
        CONTROLLER_SESSION_LABEL,
        utf8Encode(challenge.controllerId),
        challenge.nonce
    )
}

export async function signControllerRegistration(
    signer: Ed25519Signer,
    registration: ControllerRegistration
): Promise<Uint8Array> {
    return await signer.sign(controllerRegistrationMessage(registration))
}

export async function signControllerSession(
    signer: Ed25519Signer,
    challenge: ControllerSessionChallenge
): Promise<Uint8Array> {
    return await signer.sign(controllerSessionMessage(challenge))
}

export function verifyControllerRegistration(
    registration: ControllerRegistration,
    signature: Uint8Array
): boolean {
    return ed25519Verify(
        registration.publicKey,
        controllerRegistrationMessage(registration),
        signature
    )
}

export function verifyControllerSession(
    controllerSigningKey: Uint8Array,
    challenge: ControllerSessionChallenge,
    signature: Uint8Array
): boolean {
    return ed25519Verify(
        controllerSigningKey,
        controllerSessionMessage(challenge),
        signature
    )
}
