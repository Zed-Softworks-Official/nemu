import { ed25519 } from '@noble/curves/ed25519.js'
import { bytesToNumberLE } from '@noble/curves/utils.js'
import { sha512 } from '@noble/hashes/sha2.js'

import { concatBytes, equalBytes } from './bytes.ts'

export type Ed25519Signer = {
    sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>
}

const Point = ed25519.Point
const ORDER = Point.Fn.ORDER

export function ed25519PublicKey(secretKey: Uint8Array): Uint8Array {
    return ed25519.getPublicKey(secretKey)
}

export function ed25519Signer(secretKey: Uint8Array): Ed25519Signer {
    return { sign: (message) => ed25519.sign(message, secretKey) }
}

export function acceptableSigningKey(key: Uint8Array): boolean {
    if (key.length !== 32) return false
    try {
        const point = Point.fromBytes(key, false)
        return (
            equalBytes(point.toBytes(), key) &&
            !point.isSmallOrder() &&
            point.isTorsionFree()
        )
    } catch {
        return false
    }
}

export function ed25519Verify(
    publicKey: Uint8Array,
    message: Uint8Array,
    signature: Uint8Array
): boolean {
    if (signature.length !== 64 || !acceptableSigningKey(publicKey)) {
        return false
    }
    try {
        const a = Point.fromBytes(publicKey, false)
        const rBytes = signature.subarray(0, 32)
        const r = Point.fromBytes(rBytes, false)
        if (r.isSmallOrder()) return false
        const s = bytesToNumberLE(signature.subarray(32, 64))
        if (s >= ORDER) return false
        const k =
            bytesToNumberLE(sha512(concatBytes(rBytes, publicKey, message))) %
            ORDER
        const expected = Point.BASE.multiplyUnsafe(s).subtract(
            a.multiplyUnsafe(k)
        )
        return equalBytes(expected.toBytes(), rBytes)
    } catch {
        return false
    }
}
