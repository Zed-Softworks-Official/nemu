import {
    formatRequestedAt,
    useAccessClientApprovalDecisions,
    useController,
} from '@nemu/controller'
import { View } from 'react-native'

import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { isConnected } from '~/lib/connection'

export function AccessClientApprovals() {
    const { status } = useController()
    const { approvals, error, busyApprovalId, decideError, decide } =
        useAccessClientApprovalDecisions()
    const live = isConnected(status)

    const loadError = live ? error?.message : undefined
    const shownError = decideError ?? loadError

    return (
        <View className="gap-3">
            <View className="gap-1">
                <Text
                    accessibilityRole="header"
                    className="font-medium text-foreground text-lg"
                >
                    Approval requests
                </Text>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    A phone or browser on the Home network pairs without
                    approval. Other requests wait here until someone in the Home
                    approves them. Requests expire after 5 minutes.
                </Text>
            </View>
            {approvals.length === 0 ? (
                loadError ? null : (
                    <Text className="text-muted-foreground text-sm">
                        {live
                            ? 'No phones or browsers are waiting for approval.'
                            : 'Connect to your Home to see approval requests.'}
                    </Text>
                )
            ) : (
                approvals.map((approval) => (
                    <Card
                        accessibilityLabel={`Approval request from ${approval.label}`}
                        className="gap-3"
                        key={approval.approvalId}
                    >
                        <View className="gap-1">
                            <Text
                                className="font-medium text-base"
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
                        <View className="flex-row gap-2">
                            <Button
                                accessibilityLabel={`Approve ${approval.label}`}
                                disabled={busyApprovalId !== null}
                                onPress={() => void decide(approval, 'approve')}
                                title="Approve"
                            />
                            <Button
                                accessibilityLabel={`Deny ${approval.label}`}
                                disabled={busyApprovalId !== null}
                                onPress={() => void decide(approval, 'deny')}
                                title="Deny"
                                variant="ghost"
                            />
                        </View>
                    </Card>
                ))
            )}
            {shownError ? (
                <Notice
                    description={shownError}
                    title={
                        decideError
                            ? 'Couldn’t answer the request'
                            : 'Couldn’t load the approval requests'
                    }
                    tone="destructive"
                />
            ) : null}
        </View>
    )
}
