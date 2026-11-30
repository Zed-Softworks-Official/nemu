// What an approver shows of Access Client approval requests (ADR-0039): the
// pending ones, oldest first, as the list and the live events report them.

import type { AccessClientApproval } from '@nemu/protocol'

/**
 * Applies one request, from a list read or a live event, to what the
 * approver shows: a pending request is added or updated, a decided or
 * expired one is dropped.
 */
export function applyAccessClientApproval(
    shown: readonly AccessClientApproval[],
    approval: AccessClientApproval
): AccessClientApproval[] {
    const others = shown.filter((a) => a.approvalId !== approval.approvalId)
    if (approval.state !== 'pending') return others
    return [...others, approval].sort(
        (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
    )
}

/** Drops requests whose approval window has passed by `now`. */
export function pendingAccessClientApprovals(
    shown: readonly AccessClientApproval[],
    now: number
): AccessClientApproval[] {
    return shown.filter(
        (a) => a.state === 'pending' && !(Date.parse(a.expiresAt) <= now)
    )
}
