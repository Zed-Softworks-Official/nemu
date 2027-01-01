import {
    approvalsCopy,
    failureTitle,
    formatRequestedAt,
    useAccessClientApprovalDecisions,
    useController,
} from '@nemu/controller'
import { Laptop } from 'lucide-react-native'
import { ActivityIndicator, View } from 'react-native'

import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { isConnected } from '~/lib/connection'

export function AccessClientApprovals() {
    const { status } = useController()
    const {
        approvals,
        loaded,
        error,
        refresh,
        busyApprovalId,
        busyDecision,
        decideError,
        decide,
    } = useAccessClientApprovalDecisions()
    const live = isConnected(status)
    const loadError = live ? error?.message : undefined

    return (
        <View className="gap-3">
            <View className="gap-1">
                <Text
                    accessibilityRole="header"
                    className="font-medium text-foreground text-lg"
                >
                    {approvalsCopy.title}
                </Text>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {approvalsCopy.description}
                </Text>
            </View>
            {loadError ? (
                <Notice
                    description={`${loadError} Nemu keeps trying.`}
                    title={failureTitle.loadApprovals}
                    tone="destructive"
                >
                    <RetryButton onRetry={refresh} />
                </Notice>
            ) : null}
            {decideError ? (
                <Notice
                    description={decideError}
                    title={failureTitle.answerApproval}
                    tone="destructive"
                />
            ) : null}
            {live && !loaded && !loadError ? (
                <View className="flex-row items-center gap-3">
                    <ActivityIndicator color={colors.primary} />
                    <Text className="text-muted-foreground text-sm">
                        Checking for requests…
                    </Text>
                </View>
            ) : approvals.length === 0 && !loadError ? (
                <Text className="text-muted-foreground text-sm">
                    {live ? approvalsCopy.empty : approvalsCopy.unreachable}
                </Text>
            ) : null}
            {approvals.map((approval) => {
                const running =
                    busyApprovalId === approval.approvalId ? busyDecision : null
                return (
                    <Card
                        accessibilityLabel={`Approval request from ${approval.label}`}
                        className="gap-3"
                        key={approval.approvalId}
                    >
                        <View className="flex-row items-center gap-3">
                            <Laptop color={colors.mutedForeground} size={20} />
                            <View className="min-w-0 flex-1 gap-1">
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
                        </View>
                        <View className="flex-row gap-2">
                            <Button
                                accessibilityLabel={`Approve ${approval.label}`}
                                busy={running === 'approve'}
                                disabled={busyApprovalId !== null}
                                onPress={() => void decide(approval, 'approve')}
                                title={
                                    running === 'approve'
                                        ? 'Approving…'
                                        : 'Approve'
                                }
                                variant={
                                    approvals.length === 1
                                        ? 'default'
                                        : 'outline'
                                }
                            />
                            <Button
                                accessibilityLabel={`Deny ${approval.label}`}
                                busy={running === 'deny'}
                                disabled={busyApprovalId !== null}
                                onPress={() => void decide(approval, 'deny')}
                                title={running === 'deny' ? 'Denying…' : 'Deny'}
                                variant="ghost"
                            />
                        </View>
                    </Card>
                )
            })}
        </View>
    )
}
