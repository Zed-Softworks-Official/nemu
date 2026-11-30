import { useAccessClientApprovals, useController } from '@nemu/controller'
import {
    type AccessClientApproval,
    type AccessClientApprovalDecision,
    ApiError,
} from '@nemu/protocol'
import { useState } from 'react'
import { View } from 'react-native'

import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { isConnected } from '~/lib/connection'

const REFUSALS: Partial<Record<string, string>> = {
    approval_not_found: 'That request is gone. It may have expired.',
    approval_not_pending: 'Someone already decided that request.',
}

/** When a request was made, in the phone's own format. */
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

/**
 * Pending Access Client approval requests (ADR-0039): a new phone or
 * browser of this Membership waits here for one tap, over LAN or Relay. An
 * Owner sees every Membership's requests. The Controller decides who may
 * approve and shows only those.
 */
export function AccessClientApprovals() {
    const { status } = useController()
    const { approvals, error, decide } = useAccessClientApprovals()
    const [busy, setBusy] = useState<string | null>(null)
    const [decideError, setDecideError] = useState<string | null>(null)
    const live = isConnected(status)

    async function handleDecide(
        approval: AccessClientApproval,
        decision: AccessClientApprovalDecision
    ) {
        setBusy(approval.approvalId)
        setDecideError(null)
        try {
            await decide(approval.approvalId, decision)
        } catch (err) {
            setDecideError(
                (err instanceof ApiError && REFUSALS[err.code]) ||
                    (err instanceof Error && err.message) ||
                    'Could not decide that request. Try again.'
            )
        } finally {
            setBusy(null)
        }
    }

    const shownError = decideError ?? (live ? error?.message : null)

    return (
        <View className="gap-3">
            <View className="gap-1">
                <Text
                    accessibilityRole="header"
                    className="font-semibold text-foreground text-lg"
                >
                    Approval requests
                </Text>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    New phones and browsers wait here until someone in the Home
                    approves them. Requests expire after 5 minutes.
                </Text>
            </View>
            {approvals.length === 0 ? (
                <Text className="text-muted-foreground text-sm">
                    {live
                        ? 'No devices are waiting for approval.'
                        : 'Connect to your Home to see approval requests.'}
                </Text>
            ) : (
                approvals.map((approval) => (
                    <View
                        accessibilityLabel={`Approval request from ${approval.label}`}
                        className="gap-3 rounded-sm border border-border p-4"
                        key={approval.approvalId}
                    >
                        <View className="gap-0.5">
                            <Text
                                className="font-medium text-foreground"
                                numberOfLines={1}
                            >
                                {approval.label}
                            </Text>
                            <Text
                                className="text-muted-foreground text-sm"
                                numberOfLines={1}
                            >
                                {approval.email} · requested{' '}
                                {formatRequestedAt(approval.createdAt)}
                            </Text>
                        </View>
                        <View className="flex-row gap-3">
                            <Button
                                accessibilityLabel={`Approve ${approval.label}`}
                                disabled={busy !== null}
                                onPress={() =>
                                    void handleDecide(approval, 'approve')
                                }
                                title="Approve"
                            />
                            <Button
                                accessibilityLabel={`Deny ${approval.label}`}
                                disabled={busy !== null}
                                onPress={() =>
                                    void handleDecide(approval, 'deny')
                                }
                                title="Deny"
                                variant="ghost"
                            />
                        </View>
                    </View>
                ))
            )}
            {shownError ? (
                <Text accessibilityRole="alert" className="text-destructive">
                    {shownError}
                </Text>
            ) : null}
        </View>
    )
}
