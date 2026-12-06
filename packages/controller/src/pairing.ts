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

/** Error code when there is no Clerk session to pair with. */
export const SIGNED_OUT_ERROR_CODE = 'signed_out'

/**
 * The Clerk JWT template for the pair request. Its audience is one Convex
 * never receives, so a token taken from Convex can't pair (ADR-0039).
 */
export const PAIRING_TOKEN_TEMPLATE = 'nemu-pairing'

/**
 * Clerk's `getToken`, asked only for the `nemu-pairing` template; `null`
 * when signed out. The Controller takes the Account from that token, never
 * from the client.
 */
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
    /** The offline Recovery Key (ADR-0012). It never goes over the wire. */
    recoveryKey: string
    clientLabel: string
    getToken: GetPairingToken
    /** The Home to pair with; a run from another Controller is refused. */
    controllerId: string
    /** Where the new Access Client keys and Access grant are kept. */
    keyStore: AccessClientKeyStore
}

/** Error code when the Access grant does not match the pairing. */
export const INVALID_GRANT_ERROR_CODE = 'invalid_grant'

/**
 * Error code when the Recovery Key is wrong. CPace cannot tell a wrong key
 * from an impostor Controller, so both read the same.
 */
export const INVALID_RECOVERY_KEY_ERROR_CODE = 'invalid_recovery_key'

/** Error code when the Controller is not the selected Home. */
export const WRONG_HOME_ERROR_CODE = 'wrong_home'

function decode(text: string): Uint8Array {
    const bytes = b64urlDecode(text)
    if (!bytes) {
        throw new ApiError('protocol_mismatch', 'Malformed pairing message')
    }
    return bytes
}

/**
 * Checks the Access grant a pairing returned against the Controller keys the
 * client pinned and its own keys, and builds what the client keeps. Throws
 * `INVALID_GRANT_ERROR_CODE` for any mismatch.
 */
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

/**
 * Pairs a new Owner Access Client on the home network with the Recovery Key,
 * the only pairing that still runs CPace (ADR-0037, ADR-0039), as handshakes
 * on a Local link. The Access Client creates its own keys, so the exchange
 * needs no trusted transport. It pins the Controller's
 * keys from the exchange and keeps them with its keys and the Access grant.
 * No bearer token is issued or kept.
 */
/**
 * Where a Recovery Key run's messages go: a Local link's handshakes. Each returns Core's answer unparsed, or throws its
 * refusal as an `ApiError` carrying Core's code.
 */
export type RecoveryPairingChannel = {
    start(): Promise<unknown>
    exchange(runId: string, body: PairingExchangeRequest): Promise<unknown>
    confirm(runId: string, tagA: string): Promise<unknown>
}

/**
 * Pairs a new Owner Access Client with the Recovery Key, the only pairing
 * that still runs CPace (ADR-0037, ADR-0039). The Access Client creates its
 * own keys and pins the Controller's keys from the exchange, keeping them
 * with its keys and the Access grant. No bearer token is issued or kept.
 */
export async function recoverOver(
    channel: RecoveryPairingChannel,
    input: PairWithRecoveryKeyInput
): Promise<AccessClientEnrollment> {
    const { controllerId } = input
    // The CPace password is the typed key's Owner-recovery derivation. A
    // typo is refused here, before a run spends one of the Home's guesses.
    let prs: Uint8Array
    try {
        prs = ownerRecoverySecret(input.recoveryKey)
    } catch (error) {
        if (error instanceof RecoveryKeyError) throw invalidRecoveryKey()
        throw error
    }
    const keys = await input.keyStore.generate()

    // A start that names no secret is a signed run (ADR-0039), so a CPace
    // run always names its secret.
    const run = startPairingResponseSchema.parse(await channel.start())
    if (run.controllerId !== controllerId) {
        throw new ApiError(
            WRONG_HOME_ERROR_CODE,
            'This Controller belongs to a different Home'
        )
    }
    // The token is sealed to the Controller key that derives `controllerId`
    // (ADR-0041), so a listener on the link can't replay it.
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
        // A wrong key and an impostor Controller look the same from here.
        if (error instanceof CpaceError) throw invalidRecoveryKey()
        throw error
    }
    // Core never makes a small-order or torsion key, and its verifier and
    // ours must agree on every key we pin: anything else is an impostor.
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
