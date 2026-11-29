// Controller authentication to Convex (ADR-0009, NEM-134). Convex issues a
// fresh single-use nonce; the Controller signs it with its Ed25519 Controller
// identity key, and Convex verifies the signature against the key the
// Controller registered before minting a Controller session. Registration
// signs over the key being registered, so the first registration of a
// Controller ID binds it to that key. Twin of Core's
// `relay_crypto::controller_auth`.

import { lvCat, utf8Encode } from './bytes.ts'
import { type Ed25519Signer, ed25519Verify } from './signing.ts'

export const CONTROLLER_REGISTER_LABEL = utf8Encode(
    'nemu-controller-register-v1'
)
export const CONTROLLER_SESSION_LABEL = utf8Encode('nemu-controller-session-v1')

/** Convex's challenge nonces are this many bytes. */
export const CONTROLLER_NONCE_LENGTH = 32

export type ControllerRegistration = {
    controllerId: string
    /** The Ed25519 Controller identity key being registered. */
    publicKey: Uint8Array
    name: string
    /** The Controller's RFC 1918 LAN address, or `''` when it has none. */
    lanIp: string
    nonce: Uint8Array
}

export type ControllerSessionChallenge = {
    controllerId: string
    nonce: Uint8Array
}

/** The bytes the Controller signs to register (or re-register). */
export function controllerRegistrationMessage(
    registration: ControllerRegistration
): Uint8Array {
    return lvCat(
        CONTROLLER_REGISTER_LABEL,
        utf8Encode(registration.controllerId),
        registration.publicKey,
        utf8Encode(registration.name),
        utf8Encode(registration.lanIp),
        registration.nonce
    )
}

/** The bytes the Controller signs for a Controller session. */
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

/** Strict Ed25519, against the key being registered. */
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

/** Strict Ed25519, against the Controller's registered key. */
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
