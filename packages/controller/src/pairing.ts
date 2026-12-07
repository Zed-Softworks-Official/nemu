import {
    ApiError,
    type PairingConfirmResponse,
    type PairingExchangeRequest,
    pairingConfirmResponseSchema,
    pairingExchangeRequestSchema,
    pairingExchangeResponseSchema,
    startPairingResponseSchema,
} from '@nemu/protocol'
import {
    acceptableEncryptionKey,
    acceptableSigningKey,
    b64urlDecode,
    b64urlEncode,
    CpaceError,
    CpaceInitiator,
    equalBytes,
    GrantError,
    LocalPairingError,
    ownerRecoverySecret,
    RecoveryKeyError,
    sealRecoveryToken,
    verifyGrant,
    verifyPairingStart,
} from '@nemu/protocol/relay-crypto'
import type {
    AccessClientEnrollment,
    AccessClientKeyStore,
} from './access-client-keys.ts'

export const SIGNED_OUT_ERROR_CODE = 'signed_out'

export const PAIRING_TOKEN_TEMPLATE = 'nemu-pairing'

export type GetPairingToken = (options: {
    template: typeof PAIRING_TOKEN_TEMPLATE
}) => Promise<string | null>

export async function requestPairingToken(
    getToken: GetPairingToken
): Promise<string> {
    const token = await getToken({ template: PAIRING_TOKEN_TEMPLATE })
    if (!token) {
        throw new ApiError(
            SIGNED_OUT_ERROR_CODE,
            'Sign in again to pair this device.'
        )
    }
    return token
}

export type PairWithRecoveryKeyInput = {
    recoveryKey: string
    clientLabel: string
    getToken: GetPairingToken
    controllerId: string
    keyStore: AccessClientKeyStore
}

export const INVALID_GRANT_ERROR_CODE = 'invalid_grant'

export const INVALID_RECOVERY_KEY_ERROR_CODE = 'invalid_recovery_key'

export const WRONG_HOME_ERROR_CODE = 'wrong_home'

function decode(text: string): Uint8Array {
    const bytes = b64urlDecode(text)
    if (!bytes) {
        throw new ApiError('protocol_mismatch', 'Malformed pairing message')
    }
    return bytes
}

export function verifiedEnrollment(
    paired: PairingConfirmResponse,
    controllerId: string,
    pinned: { signingKey: Uint8Array; encryptionKey: Uint8Array },
    keys: { signingKey: Uint8Array; encryptionKey: Uint8Array }
): AccessClientEnrollment {
    try {
        if (paired.controllerId !== controllerId) {
            throw new GrantError('malformed')
        }
        const grant = verifyGrant(paired.grant, controllerId, pinned.signingKey)
        if (
            grant.accessClientId !== paired.accessClientId ||
            grant.membershipId !== paired.membershipId ||
            !equalBytes(grant.signingKey, keys.signingKey) ||
            !equalBytes(grant.encryptionKey, keys.encryptionKey)
        ) {
            throw new GrantError('malformed')
        }
    } catch (error) {
        if (error instanceof GrantError) {
            throw new ApiError(
                INVALID_GRANT_ERROR_CODE,
                'The Controller issued an Access grant that does not match this pairing'
            )
        }
        throw error
    }
    return {
        controllerId,
        accessClientId: paired.accessClientId,
        membershipId: paired.membershipId,
        grant: paired.grant,
        controllerSigningKey: pinned.signingKey,
        controllerEncryptionKey: pinned.encryptionKey,
    }
}

function verifiedRecoveryStart(
    signed: unknown,
    runId: string,
    controllerId: string
) {
    try {
        const start = verifyPairingStart(signed, { controllerId })
        if (start.runId !== runId) throw new LocalPairingError('wrong_run')
        return start
    } catch (error) {
        if (!(error instanceof LocalPairingError)) throw error
        throw new ApiError(
            error.code === 'wrong_home' ? WRONG_HOME_ERROR_CODE : error.code,
            'The Controller did not prove it is this Home'
        )
    }
}

function invalidRecoveryKey(): ApiError {
    return new ApiError(
        INVALID_RECOVERY_KEY_ERROR_CODE,
        'The Recovery Key is wrong'
    )
}

export type RecoveryPairingChannel = {
    start(): Promise<unknown>
    exchange(runId: string, body: PairingExchangeRequest): Promise<unknown>
    confirm(runId: string, tagA: string): Promise<unknown>
}

export async function recoverOver(
    channel: RecoveryPairingChannel,
    input: PairWithRecoveryKeyInput
): Promise<AccessClientEnrollment> {
    const { controllerId } = input
    let prs: Uint8Array
    try {
        prs = ownerRecoverySecret(input.recoveryKey)
    } catch (error) {
        if (error instanceof RecoveryKeyError) throw invalidRecoveryKey()
        throw error
    }
    const keys = await input.keyStore.generate()

    const run = startPairingResponseSchema.parse(await channel.start())
    if (run.controllerId !== controllerId) {
        throw new ApiError(
            WRONG_HOME_ERROR_CODE,
            'This Controller belongs to a different Home'
        )
    }
    const start = verifiedRecoveryStart(run.start, run.runId, controllerId)
    const sealedToken = sealRecoveryToken(
        start,
        await requestPairingToken(input.getToken)
    )
    const initiator = new CpaceInitiator(
        { prs, controllerId, sid: decode(run.sid) },
        { signingKey: keys.signingKey, encryptionKey: keys.encryptionKey }
    )

    const reply = pairingExchangeResponseSchema.parse(
        await channel.exchange(
            run.runId,
            pairingExchangeRequestSchema.parse({
                ya: b64urlEncode(initiator.message.ya),
                adA: b64urlEncode(initiator.message.adA),
                clientLabel: input.clientLabel,
                sealedToken,
            })
        )
    )
    let outcome: ReturnType<CpaceInitiator['finish']>
    try {
        outcome = initiator.finish({
            yb: decode(reply.yb),
            adB: decode(reply.adB),
            tagB: decode(reply.tagB),
        })
    } catch (error) {
        if (error instanceof CpaceError) throw invalidRecoveryKey()
        throw error
    }
    if (
        !acceptableSigningKey(outcome.controllerKeys.signingKey) ||
        !acceptableEncryptionKey(outcome.controllerKeys.encryptionKey) ||
        !equalBytes(outcome.controllerKeys.signingKey, start.signingKey) ||
        !equalBytes(outcome.controllerKeys.encryptionKey, start.encryptionKey)
    ) {
        throw invalidRecoveryKey()
    }

    const paired = pairingConfirmResponseSchema.parse(
        await channel.confirm(run.runId, b64urlEncode(outcome.tagA))
    )
    const enrollment = verifiedEnrollment(
        paired,
        controllerId,
        outcome.controllerKeys,
        keys
    )
    await input.keyStore.save({ keys, enrollment })
    return enrollment
}
