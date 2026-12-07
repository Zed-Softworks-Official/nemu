import { type AccessClientApproval, ApiError } from '@nemu/protocol'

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

export function pendingAccessClientApprovals(
    shown: readonly AccessClientApproval[],
    now: number
): AccessClientApproval[] {
    return shown.filter(
        (a) => a.state === 'pending' && !(Date.parse(a.expiresAt) <= now)
    )
}

const DECISION_REFUSALS: Partial<Record<string, string>> = {
    approval_not_found: 'That request is gone. It may have expired.',
    approval_not_pending: 'Someone already decided that request.',
}

export function approvalDecisionError(err: unknown): string {
    return (
        (err instanceof ApiError && DECISION_REFUSALS[err.code]) ||
        (err instanceof Error && err.message) ||
        'Could not decide that request. Try again.'
    )
}

export function formatRequestedAt(iso: string): string {
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return iso
    return date.toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    })
}
