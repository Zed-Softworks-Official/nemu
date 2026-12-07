import {
    ApiError,
    type ApprovedChannelHandoff,
    approvedChannelHandoffSchema,
    channelHandoffRequestSchema,
    type ReleaseChannel,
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

export const channelHandoffOfferSchema = channelHandoffRequestSchema.omit({
    type: true,
})
export type ChannelHandoffOffer = z.infer<typeof channelHandoffOfferSchema>

export const channelHandoffGrantSchema = approvedChannelHandoffSchema.extend({
    controllerSigningKey: z.string().min(1),
})
export type ChannelHandoffGrant = z.infer<typeof channelHandoffGrantSchema>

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
        return verifyControllerEncryptionKey(grant, {
            controllerId,
            identityKey: signingKey,
        })
    } catch (error) {
        if (error instanceof ControllerEncryptionKeyError) throw invalidGrant()
        throw error
    }
}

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
