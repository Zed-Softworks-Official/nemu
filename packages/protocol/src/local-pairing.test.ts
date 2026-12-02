import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    controllerReplySchema,
    controllerRequestSchema,
} from './controller-request.ts'
import {
    accessClientApprovalStatusSchema,
    accessClientApprovalsResponseSchema,
    decideAccessClientApprovalRequestSchema,
    deviceEventSchema,
    isLocalPairingErrorCode,
    LOCAL_PAIRING_ERROR_CODES,
    pairingHandshakeReplySchema,
    pairingHandshakeSchema,
    pairResponseSchema,
    sealedPairRequestSchema,
    signedPairingStartSchema,
} from './index.ts'

const grant = {
    controllerId: 'nemu_0123456789abcdef',
    accessClientId: 'ac_1',
    membershipId: 'mem_1',
    grant: 'eyJ.eyJ.sig',
}

const approval = {
    approvalId: 'apr_1',
    membershipId: 'mem_1',
    email: 'alex@example.com',
    label: 'Alex’s iPhone',
    createdAt: '2026-11-29T10:00:00.000Z',
    expiresAt: '2026-11-29T10:05:00.000Z',
    state: 'pending',
}

describe('Local pairing without a Pairing code (ADR-0039)', () => {
    it('names every new failure reason', () => {
        assert.deepEqual(
            [...LOCAL_PAIRING_ERROR_CODES],
            [
                'controller_unregistered',
                'controller_id_mismatch',
                'claim_window_closed',
                'not_a_member',
                'approval_denied',
                'approval_expired',
                'too_many_pending_approvals',
            ]
        )
        assert.ok(isLocalPairingErrorCode('not_a_member'))
        assert.equal(isLocalPairingErrorCode('invalid_code'), false)
    })

    it('carries the signed start and the sealed pair request strictly', () => {
        const start = {
            runId: 'run_1',
            controllerId: 'nemu_0123456789abcdef',
            nonce: 'AA',
            signingKey: 'AA',
            encryptionKey: 'AA',
            signature: 'AA',
        }
        assert.deepEqual(signedPairingStartSchema.parse(start), start)
        assert.equal(
            signedPairingStartSchema.safeParse({ ...start, sid: 'AA' }).success,
            false
        )
        const sealed = { runId: 'run_1', enc: 'AA', ciphertext: 'AA' }
        assert.deepEqual(sealedPairRequestSchema.parse(sealed), sealed)
        // The Account comes from the sealed Clerk token, never clear fields.
        assert.equal(
            sealedPairRequestSchema.safeParse({ ...sealed, userId: 'user_1' })
                .success,
            false
        )
    })

    it('answers a pair request with a grant or an approval to wait on', () => {
        assert.deepEqual(
            pairResponseSchema.parse({ outcome: 'paired', ...grant }),
            { outcome: 'paired', ...grant }
        )
        assert.deepEqual(
            pairResponseSchema.parse({
                outcome: 'awaitingApproval',
                approvalId: 'apr_1',
                expiresAt: approval.expiresAt,
            }),
            {
                outcome: 'awaitingApproval',
                approvalId: 'apr_1',
                expiresAt: approval.expiresAt,
            }
        )
    })

    it('gives the waiting Access Client its grant only once approved', () => {
        assert.deepEqual(
            accessClientApprovalStatusSchema.parse({
                state: 'approved',
                ...grant,
            }),
            { state: 'approved', ...grant }
        )
        assert.equal(
            accessClientApprovalStatusSchema.safeParse({ state: 'approved' })
                .success,
            false
        )
        for (const state of ['denied', 'expired'] as const) {
            assert.deepEqual(
                accessClientApprovalStatusSchema.parse({ state }),
                {
                    state,
                }
            )
        }
    })

    it('lists and decides approval requests over LAN', () => {
        assert.deepEqual(
            accessClientApprovalsResponseSchema.parse({
                approvals: [approval],
            }),
            { approvals: [approval] }
        )
        assert.deepEqual(
            decideAccessClientApprovalRequestSchema.parse({ decision: 'deny' }),
            { decision: 'deny' }
        )
        assert.equal(
            decideAccessClientApprovalRequestSchema.safeParse({
                decision: 'maybe',
            }).success,
            false
        )
    })

    it('announces approval requests on the live event transport', () => {
        const event = { type: 'accessClientApproval', approval }
        assert.deepEqual(deviceEventSchema.parse(event), event)
        assert.equal(
            deviceEventSchema.safeParse({
                type: 'accessClientApproval',
                approval: { ...approval, state: 'unknown' },
            }).success,
            false
        )
    })

    it('lists and decides approval requests over Relay', () => {
        assert.deepEqual(
            controllerRequestSchema.parse({
                type: 'listAccessClientApprovals',
            }),
            { type: 'listAccessClientApprovals' }
        )
        const decide = {
            type: 'decideAccessClientApproval',
            approvalId: 'apr_1',
            decision: 'approve',
        }
        assert.deepEqual(controllerRequestSchema.parse(decide), decide)
        assert.deepEqual(
            controllerReplySchema.parse({
                type: 'accessClientApprovals',
                approvals: [approval],
            }),
            { type: 'accessClientApprovals', approvals: [approval] }
        )
        assert.deepEqual(
            controllerReplySchema.parse({
                type: 'accessClientApproval',
                approval: { ...approval, state: 'approved' },
            }),
            {
                type: 'accessClientApproval',
                approval: { ...approval, state: 'approved' },
            }
        )
    })
})

describe('Pairing handshakes on a Local link', () => {
    const grant = {
        controllerId: 'nemu_00000000feedbeef',
        accessClientId: 'ac-1',
        membershipId: 'm-1',
        grant: 'header.payload.signature',
    }

    it('reads every handshake a client with no Access grant sends', () => {
        for (const message of [
            { type: 'startPairing' },
            { type: 'startPairing', secret: 'recoveryKey' },
            {
                type: 'pair',
                request: { runId: 'run-1', enc: 'e', ciphertext: 'c' },
            },
            {
                type: 'exchangePairingKeys',
                runId: 'run-1',
                ya: 'ya',
                adA: 'ad',
                clientLabel: 'phone',
                sealedToken: { enc: 'e', ciphertext: 'c' },
            },
            { type: 'confirmPairing', runId: 'run-1', tagA: 'tag' },
            { type: 'getApprovalStatus', approvalId: 'approval-1' },
        ]) {
            assert.deepEqual(pairingHandshakeSchema.parse(message), message)
        }
    })

    it('refuses a handshake with fields Core does not read', () => {
        assert.equal(
            pairingHandshakeSchema.safeParse({
                type: 'startPairing',
                userId: 'owner-1',
            }).success,
            false
        )
    })

    it('reads every reply Core sends', () => {
        for (const reply of [
            {
                type: 'signedPairingStart',
                runId: 'run-1',
                controllerId: 'nemu_00000000feedbeef',
                nonce: 'n',
                signingKey: 's',
                encryptionKey: 'e',
                signature: 'sig',
            },
            {
                type: 'recoveryPairingStart',
                runId: 'run-1',
                sid: 'sid',
                controllerId: 'nemu_00000000feedbeef',
                start: {
                    runId: 'run-1',
                    controllerId: 'nemu_00000000feedbeef',
                    nonce: 'n',
                    signingKey: 's',
                    encryptionKey: 'e',
                    signature: 'sig',
                },
            },
            { type: 'pairOutcome', outcome: 'paired', ...grant },
            {
                type: 'pairOutcome',
                outcome: 'awaitingApproval',
                approvalId: 'approval-1',
                expiresAt: '2026-12-01T10:00:00Z',
            },
            { type: 'pairingKeys', yb: 'yb', adB: 'ad', tagB: 'tag' },
            { type: 'paired', ...grant },
            { type: 'approvalStatus', state: 'approved', ...grant },
            { type: 'approvalStatus', state: 'denied' },
            {
                type: 'commandResult',
                ok: false,
                error: { code: 'needs_local_link', message: 'At home.' },
            },
        ]) {
            assert.deepEqual(pairingHandshakeReplySchema.parse(reply), reply)
        }
    })
})
