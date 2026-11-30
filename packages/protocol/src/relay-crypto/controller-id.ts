// The Controller ID is derived from the Controller's first Ed25519 identity
// key (ADR-0041), so no other key can hold it. Core's `crypto` and
// `identity` modules are the Rust twins; both are pinned by the
// `controllerId` wire vector, with the LAN hostname named for the ID.

import { sha256 } from '@noble/hashes/sha2.js'

import { hexEncode, lvCat, utf8Encode } from './bytes.ts'

export const CONTROLLER_ID_LABEL = 'nemu-controller-id-v1'

const CONTROLLER_ID_PATTERN = /^nemu_[0-9a-f]{32}$/

export function deriveControllerId(signingPublicKey: Uint8Array): string {
    const digest = sha256(
        lvCat(utf8Encode(CONTROLLER_ID_LABEL), signingPublicKey)
    )
    return `nemu_${hexEncode(digest.subarray(0, 16))}`
}

export function isControllerId(value: unknown): value is string {
    return typeof value === 'string' && CONTROLLER_ID_PATTERN.test(value)
}

/** The LAN hostname for a Controller ID: `_` becomes `-` under the LAN zone. */
export function lanHostnameFor(controllerId: string, zone: string): string {
    return `${controllerId.replaceAll('_', '-')}.lan.${zone}`
}
