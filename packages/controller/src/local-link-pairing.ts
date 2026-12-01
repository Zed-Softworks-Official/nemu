// Pairing over a Local link (ADR-0039, ADR-0044): the same signed and
// Recovery Key runs as on the LAN HTTP routes, carried as handshake
// messages, which Core runs only on a Local link. The run's messages and
// checks are `pairOver` and `recoverOver`; only the carrier differs.

import {
    ApiError,
    type PairingHandshake,
    type PairingHandshakeReply,
} from '@nemu/protocol'
import type { AccessClientEnrollment } from './access-client-keys.ts'
import {
    type PairingChannel,
    type PairLocallyInput,
    pairOver,
} from './local-pairing.ts'
import {
    type PairWithRecoveryKeyInput,
    type RecoveryPairingChannel,
    recoverOver,
} from './pairing.ts'
import type { LocalLink } from './transports/local-link.ts'

/** Sends one handshake and returns Core's answer without its `type`. */
async function ask(
    link: LocalLink,
    message: PairingHandshake,
    expected: PairingHandshakeReply['type']
): Promise<Record<string, unknown>> {
    const reply = await link.handshake(message)
    if (reply.type === 'commandResult') {
        throw new ApiError(reply.error.code, reply.error.message)
    }
    if (reply.type !== expected) {
        throw new ApiError(
            'protocol_mismatch',
            `The Controller answered ${message.type} with ${reply.type}`
        )
    }
    const { type: _, ...answer } = reply
    return answer
}

function linkPairingChannel(link: LocalLink): PairingChannel {
    return {
        start: () => ask(link, { type: 'startPairing' }, 'signedPairingStart'),
        pair: (request) => ask(link, { type: 'pair', request }, 'pairOutcome'),
        approvalStatus: (approvalId) =>
            ask(
                link,
                { type: 'getApprovalStatus', approvalId },
                'approvalStatus'
            ),
    }
}

function linkRecoveryChannel(link: LocalLink): RecoveryPairingChannel {
    return {
        start: () =>
            ask(
                link,
                { type: 'startPairing', secret: 'recoveryKey' },
                'recoveryPairingStart'
            ),
        exchange: (runId, body) =>
            ask(
                link,
                { type: 'exchangePairingKeys', runId, ...body },
                'pairingKeys'
            ),
        confirm: (runId, tagA) =>
            ask(link, { type: 'confirmPairing', runId, tagA }, 'paired'),
    }
}

/**
 * Pairs over `link` without a code: a First-Owner claim, an accepted
 * Invitation, an Owner's new Access Client, or a Member's one that waits
 * for approval. As `pairLocally`, nothing secret is made or sent before the
 * Controller's signed start verifies against `input.controllerId`.
 */
export function pairOverLocalLink(
    link: LocalLink,
    input: PairLocallyInput
): Promise<AccessClientEnrollment> {
    return pairOver(linkPairingChannel(link), input)
}

/** Pairs a new Owner Access Client over `link` with the Recovery Key. */
export function recoverOverLocalLink(
    link: LocalLink,
    input: Omit<PairWithRecoveryKeyInput, 'expectedControllerId'> & {
        controllerId: string
    }
): Promise<AccessClientEnrollment> {
    return recoverOver(linkRecoveryChannel(link), input)
}
