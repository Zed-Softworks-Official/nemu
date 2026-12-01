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
