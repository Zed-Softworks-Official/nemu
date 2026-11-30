import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccessClientApproval } from '@nemu/protocol'
import {
    applyAccessClientApproval,
    pendingAccessClientApprovals,
} from './access-client-approvals.ts'

const request = (
    approvalId: string,
    createdAt: string,
    state: AccessClientApproval['state'] = 'pending'
): AccessClientApproval => ({
    approvalId,
    membershipId: 'mem_1',
    email: 'sam@example.com',
    label: `${approvalId} phone`,
    createdAt,
    expiresAt: '2026-11-29T10:05:00Z',
    state,
})

describe('Access Client approvals an approver shows', () => {
    it('adds new requests oldest first and updates a known one in place', () => {
        let shown = applyAccessClientApproval(
            [],
            request('b', '2026-11-29T10:01:00Z')
        )
        shown = applyAccessClientApproval(
            shown,
            request('a', '2026-11-29T10:00:00Z')
        )
        shown = applyAccessClientApproval(shown, {
            ...request('b', '2026-11-29T10:01:00Z'),
            label: 'renamed',
        })
        assert.deepEqual(
            shown.map((a) => `${a.approvalId}:${a.label}`),
            ['a:a phone', 'b:renamed']
        )
    })

    it('drops a request once it is approved, denied or expired', () => {
        const shown = [
            request('a', '2026-11-29T10:00:00Z'),
            request('b', '2026-11-29T10:01:00Z'),
            request('c', '2026-11-29T10:02:00Z'),
        ]
        let next = applyAccessClientApproval(
            shown,
            request('a', '2026-11-29T10:00:00Z', 'approved')
        )
        next = applyAccessClientApproval(
            next,
            request('b', '2026-11-29T10:01:00Z', 'denied')
        )
        next = applyAccessClientApproval(
            next,
            request('c', '2026-11-29T10:02:00Z', 'expired')
        )
        assert.deepEqual(next, [])
    })

    it('hides requests past their expiry before the Controller says so', () => {
        const shown = [request('a', '2026-11-29T10:00:00Z')]
        assert.equal(
            pendingAccessClientApprovals(
                shown,
                Date.parse('2026-11-29T10:04:59Z')
            ).length,
            1
        )
        assert.deepEqual(
            pendingAccessClientApprovals(
                shown,
                Date.parse('2026-11-29T10:05:00Z')
            ),
            []
        )
    })
})
