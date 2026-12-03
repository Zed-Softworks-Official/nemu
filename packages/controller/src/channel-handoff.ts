// Channel handoff (ADR-0046): the Stable and Canary dashboards are different
// origins, so a browser's Access Client keys can't move between them. The
// new dashboard makes its own keys and offers their public halves, with its
// Account proof, to the dashboard that is already paired; that one approves
// the handoff on a Local link or over the Relay and hands the Access grant
// back. Offer and grant travel by top-level navigation, never through Convex.

import {
    ApiError,
    type ApprovedChannelHandoff,
    approvedChannelHandoffSchema,
    type ReleaseChannel,
    releaseChannelSchema,
} from '@nemu/protocol'
import {
    acceptableSigningKey,
    b64urlDecode,
    b64urlEncode,
    ControllerEncryptionKeyError,
    deriveControllerId,
    verifyControllerEncryptionKey,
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
 * What the approving dashboard hands back: the Controller's reply, with the
 * new Access Client's grant and the Controller's signed encryption key, and
 * the Controller signing key the approver pinned at its own pairing,
 * base64url.
 */
export const channelHandoffGrantSchema = approvedChannelHandoffSchema.extend({
    controllerSigningKey: z.string().min(1),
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

/** The grant for an approved offer, with the approver's pinned signing key. */
export function channelHandoffGrant(
    approved: ApprovedChannelHandoff,
    pinned: Pick<AccessClientEnrollment, 'controllerSigningKey'>
): ChannelHandoffGrant {
    return {
        ...approved,
        controllerSigningKey: b64urlEncode(pinned.controllerSigningKey),
    }
}

function invalidGrant(): ApiError {
    return new ApiError(
        INVALID_GRANT_ERROR_CODE,
        'The Channel handoff did not give this dashboard a grant for this Home'
    )
}

function signedEncryptionKey(
    grant: ChannelHandoffGrant,
    controllerId: string,
    signingKey: Uint8Array
): Uint8Array {
    try {
        return verifyControllerEncryptionKey(grant, controllerId, signingKey)
    } catch (error) {
        if (error instanceof ControllerEncryptionKeyError) throw invalidGrant()
        throw error
    }
}

/**
 * Keeps `keys` with the grant a Channel handoff returned, on the new
 * dashboard. The Controller signing key must derive `controllerId`
 * (ADR-0041), and must have signed both the grant, for exactly `keys`, and
 * the Controller encryption key.
 */
export async function collectChannelHandoff(input: {
    controllerId: string
    keys: AccessClientKeys
    keyStore: AccessClientKeyStore
    grant: ChannelHandoffGrant
}): Promise<AccessClientEnrollment> {
    const { grant, controllerId, keys } = input
    const signingKey = b64urlDecode(grant.controllerSigningKey)
    if (
        signingKey?.length !== 32 ||
        !acceptableSigningKey(signingKey) ||
        deriveControllerId(signingKey) !== controllerId
    ) {
        throw invalidGrant()
    }
    const encryptionKey = signedEncryptionKey(grant, controllerId, signingKey)
    const enrollment = verifiedEnrollment(
        grant,
        controllerId,
        { signingKey, encryptionKey },
        keys
    )
    await input.keyStore.save({ keys, enrollment })
    return enrollment
}
