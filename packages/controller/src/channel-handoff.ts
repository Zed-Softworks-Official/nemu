// Channel handoff (ADR-0046): the Stable and Canary dashboards are different
// origins, so a browser's Access Client keys can't move between them. The
// new dashboard makes its own keys and offers their public halves, with its
// Account proof, to the dashboard that is already paired; that one approves
// the handoff on a Local link or over the Relay and hands the Access grant
// back. Offer and grant travel by top-level navigation, never through Convex.

import {
    ApiError,
    type PairingGrant,
    pairingGrantSchema,
    type ReleaseChannel,
    releaseChannelSchema,
} from '@nemu/protocol'
import {
    acceptableEncryptionKey,
    acceptableSigningKey,
    b64urlDecode,
    b64urlEncode,
    deriveControllerId,
} from '@nemu/protocol/relay-crypto'
import { z } from 'zod'
import type {
    AccessClientEnrollment,
    AccessClientKeyStore,
    AccessClientKeys,
} from './access-client-keys.ts'
import {
    type GetPairingToken,
    INVALID_GRANT_ERROR_CODE,
    requestPairingToken,
    verifiedEnrollment,
} from './pairing.ts'

/** What the new dashboard offers the paired one. */
export const channelHandoffOfferSchema = z.object({
    /** The dashboard the new Access Client belongs to. */
    dashboard: releaseChannelSchema,
    /** Its Account's `nemu-pairing` token. */
    pairingToken: z.string().min(1),
    /** Its Ed25519 public key, base64url. */
    signingKey: z.string().min(1),
    /** Its X25519 public key, base64url. */
    encryptionKey: z.string().min(1),
})
export type ChannelHandoffOffer = z.infer<typeof channelHandoffOfferSchema>

/**
 * What the approving dashboard hands back: the new Access Client's grant,
 * and the Controller keys the approver pinned at its own pairing, base64url.
 */
export const channelHandoffGrantSchema = pairingGrantSchema.extend({
    controllerSigningKey: z.string().min(1),
    controllerEncryptionKey: z.string().min(1),
})
export type ChannelHandoffGrant = z.infer<typeof channelHandoffGrantSchema>

/** The offer for `keys`, made on the new dashboard. */
export async function createChannelHandoffOffer(input: {
    dashboard: ReleaseChannel
    keys: AccessClientKeys
    getToken: GetPairingToken
}): Promise<ChannelHandoffOffer> {
    return {
        dashboard: input.dashboard,
        pairingToken: await requestPairingToken(input.getToken),
        signingKey: b64urlEncode(input.keys.signingKey),
        encryptionKey: b64urlEncode(input.keys.encryptionKey),
    }
}

/** The grant for an approved offer, with the approver's pinned keys. */
export function channelHandoffGrant(
    paired: PairingGrant,
    pinned: Pick<
        AccessClientEnrollment,
        'controllerSigningKey' | 'controllerEncryptionKey'
    >
): ChannelHandoffGrant {
    return {
        ...paired,
        controllerSigningKey: b64urlEncode(pinned.controllerSigningKey),
        controllerEncryptionKey: b64urlEncode(pinned.controllerEncryptionKey),
    }
}

function invalidGrant(): ApiError {
    return new ApiError(
        INVALID_GRANT_ERROR_CODE,
        'The Channel handoff did not give this dashboard a grant for this Home'
    )
}

/**
 * Keeps `keys` with the grant a Channel handoff returned, on the new
 * dashboard. The Controller signing key must derive `controllerId`
 * (ADR-0041), and the grant must be signed by it for exactly `keys`; the
 * encryption key comes from the approver, who pinned it when it paired.
 */
export async function collectChannelHandoff(input: {
    controllerId: string
    keys: AccessClientKeys
    keyStore: AccessClientKeyStore
    grant: ChannelHandoffGrant
}): Promise<AccessClientEnrollment> {
    const { grant, controllerId, keys } = input
    const signingKey = b64urlDecode(grant.controllerSigningKey)
    const encryptionKey = b64urlDecode(grant.controllerEncryptionKey)
    if (
        signingKey?.length !== 32 ||
        encryptionKey?.length !== 32 ||
        !acceptableSigningKey(signingKey) ||
        !acceptableEncryptionKey(encryptionKey) ||
        deriveControllerId(signingKey) !== controllerId
    ) {
        throw invalidGrant()
    }
    const enrollment = verifiedEnrollment(
        grant,
        controllerId,
        { signingKey, encryptionKey },
        keys
    )
    await input.keyStore.save({ keys, enrollment })
    return enrollment
}
