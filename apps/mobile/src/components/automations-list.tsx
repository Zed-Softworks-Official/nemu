import {
    failureTitle,
    STALE_VALUES,
    useController,
    useControllerSession,
} from '@nemu/controller'
import {
    AUTOMATION_LIMIT_TEXT,
    atAutomationLimit,
} from '@nemu/controller/automation-checks'
import { useStateFieldsIfAny } from '@nemu/controller/automation-hooks'
import { rereadsAutomationList } from '@nemu/controller/automation-pushes'
import {
    automationCopy,
    instantText,
    needsAttentionText,
    runResultText,
    type TextLookup,
    triggersSummary,
} from '@nemu/controller/automation-text'
import { useHomeTimeAndPlace } from '@nemu/controller/home-time-and-place'
import type { AutomationSummary } from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { useRouter, useSegments } from 'expo-router'
import { Plus, ServerOff, TriangleAlert, Workflow } from 'lucide-react-native'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, View } from 'react-native'

import { ConnectionNotice } from '~/components/connection-notice'
import { useHomeControl } from '~/components/home-control'
import { HomeTimeAndPlace } from '~/components/home-time-and-place'
import { MembershipRoleProvider } from '~/components/membership-role'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage } from '~/lib/connection'
import { automationSheetHref, newAutomationSheetHref } from '~/lib/tab-routes'
import { useAutomationsSupported } from '~/lib/use-automations-supported'
import { useOnReconnect } from '~/lib/use-on-reconnect'

export function AutomationsBody() {
    const { live } = useHomeControl()
    const supported = useAutomationsSupported()
    if (supported === null) {
        return live ? (
            <ReadingAutomations />
        ) : (
            <ConnectionNotice missing="Your Automations" />
        )
    }
    if (!supported) {
        return (
            <Empty
                description={automationCopy.unsupported.description}
                icon={ServerOff}
                title={automationCopy.unsupported.title}
            />
        )
    }
    return <AutomationList />
}

function ReadingAutomations() {
    return (
        <ActivityIndicator
            accessibilityLabel="Reading the Automations…"
            color={colors.primary}
        />
    )
}

function useAutomationList() {
    const { connection, listAutomations } = useController()
    const [automations, setAutomations] = useState<AutomationSummary[] | null>(
        null
    )
    const [error, setError] = useState<string | null>(null)

    const refresh = useCallback(async () => {
        try {
            setAutomations(await listAutomations())
            setError(null)
        } catch (cause) {
            setError(errorMessage(cause, ''))
        }
    }, [listAutomations])

    useEffect(() => {
        void refresh()
        return connection.subscribeEvents((event) => {
            if (rereadsAutomationList(event)) void refresh()
        })
    }, [connection, refresh])

    useOnReconnect(
        useCallback(() => {
            setError(null)
            void refresh()
        }, [refresh])
    )

    return { automations, error, refresh }
}

function AutomationList() {
    const router = useRouter()
    const segments = useSegments()
    const { automations, error, refresh } = useAutomationList()
    const { loaded } = useHomeTimeAndPlace()
    const timezone = loaded?.timezone.timezone ?? null
    const owner = useControllerSession()?.role === 'owner'
    const { devices, live } = useHomeControl()
    const failed = live && error !== null
    const lookup: TextLookup = {
        deviceName: (deviceId) =>
            devices?.find((device) => device.id === deviceId)?.name ??
            automationCopy.unknownDevice,
        fields: useStateFieldsIfAny(),
    }
    const newButton = (
        <Button
            disabled={!live}
            icon={Plus}
            onPress={() => router.push(newAutomationSheetHref(segments))}
            title={automationCopy.newAutomation}
        />
    )
    const tryAgain = <RetryButton onRetry={refresh} />

    return (
        <View className="gap-4">
            <ConnectionNotice
                missing={automations === null ? 'Your Automations' : undefined}
            />
            {owner && loaded?.timezone.timezone === null ? (
                <View accessibilityLabel="Set up schedules" className="gap-3">
                    <Text className="text-muted-foreground text-sm leading-relaxed">
                        {automationCopy.needsTimezone} This phone’s timezone is
                        filled in: check it, then save.
                    </Text>
                    <MembershipRoleProvider>
                        <HomeTimeAndPlace />
                    </MembershipRoleProvider>
                </View>
            ) : null}
            {automations === null && live ? (
                failed ? (
                    <Empty
                        description={error}
                        failed
                        title={failureTitle.loadAutomations}
                    >
                        {tryAgain}
                    </Empty>
                ) : (
                    <ReadingAutomations />
                )
            ) : null}
            {automations !== null && failed ? (
                <Notice
                    description={`${STALE_VALUES} ${error}`.trim()}
                    title={failureTitle.refreshAutomations}
                    tone="destructive"
                >
                    {tryAgain}
                </Notice>
            ) : null}
            {automations === null ? null : automations.length === 0 ? (
                <Empty
                    description={automationCopy.noneYet.description}
                    icon={Workflow}
                    title={automationCopy.noneYet.title}
                >
                    {newButton}
                </Empty>
            ) : atAutomationLimit(automations.length) ? (
                <Text className="text-muted-foreground text-sm">
                    {AUTOMATION_LIMIT_TEXT}
                </Text>
            ) : (
                <View className="flex-row">{newButton}</View>
            )}
            {(automations ?? []).map((automation) => (
                <AutomationRow
                    automation={automation}
                    current={live && !failed}
                    key={automation.id}
                    lookup={lookup}
                    onPress={() =>
                        router.push(
                            automationSheetHref(segments, automation.id)
                        )
                    }
                    timezone={timezone}
                />
            ))}
        </View>
    )
}

function AutomationRow({
    automation,
    current,
    timezone,
    lookup,
    onPress,
}: {
    automation: AutomationSummary
    current: boolean
    timezone: string | null
    lookup: TextLookup
    onPress: () => void
}) {
    const last = automation.lastRun
    return (
        <Pressable
            accessibilityHint="Opens the Automation"
            accessibilityLabel={automation.name}
            accessibilityRole="button"
            className="gap-1 rounded-sm border border-border bg-card p-4 active:bg-muted"
            onPress={onPress}
        >
            <View className="flex-row items-center justify-between gap-3">
                <Text className="min-w-0 flex-1 font-medium text-base text-foreground">
                    {automation.name}
                </Text>
                <Text
                    className={cn(
                        'text-sm',
                        current && automation.enabled
                            ? 'text-primary'
                            : 'text-muted-foreground'
                    )}
                >
                    {automation.enabled ? 'On' : 'Off'}
                </Text>
            </View>
            <Text className="text-muted-foreground text-sm">
                {triggersSummary(
                    automation.firstTrigger,
                    automation.triggerKinds.length,
                    lookup
                )}
            </Text>
            <Text className="text-muted-foreground text-xs">
                {last
                    ? `Last run ${instantText(last.ranAt ?? last.dueAt, timezone)} · ${runResultText(last)}`
                    : automationCopy.neverRun}
            </Text>
            {automation.needsAttention ? (
                <View className="flex-row gap-2 pt-1">
                    <TriangleAlert color={colors.warning} size={16} />
                    <Text className="min-w-0 flex-1 text-foreground text-sm">
                        {needsAttentionText(automation.needsAttention)}
                    </Text>
                </View>
            ) : null}
        </Pressable>
    )
}
