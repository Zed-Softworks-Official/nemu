import {
    useController,
    useControllerFeature,
    useControllerSession,
} from '@nemu/controller'
import {
    AUTOMATION_LIMIT_TEXT,
    atAutomationLimit,
} from '@nemu/controller/automation-checks'
import { useStateFieldsIfAny } from '@nemu/controller/automation-hooks'
import { rereadsAutomationList } from '@nemu/controller/automation-pushes'
import {
    instantText,
    needsAttentionText,
    runResultText,
    type TextLookup,
    triggersSummary,
} from '@nemu/controller/automation-text'
import { useHomeTimeAndPlace } from '@nemu/controller/home-time-and-place'
import type { AutomationSummary } from '@nemu/protocol'
import { useRouter, useSegments } from 'expo-router'
import { Plus, ServerOff, TriangleAlert, Workflow } from 'lucide-react-native'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, View } from 'react-native'
import { useHomeControl } from '~/components/home-control'
import { HomeTimeAndPlace } from '~/components/home-time-and-place'
import { MembershipRoleProvider } from '~/components/membership-role'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage } from '~/lib/connection'
import { automationSheetHref, newAutomationSheetHref } from '~/lib/tab-routes'

export function AutomationsBody() {
    const supported = useControllerFeature('automations')
    if (supported === null) return <ReadingAutomations />
    if (!supported) {
        return (
            <Empty
                description="This Controller doesn’t run Automations yet. Update it to use them."
                icon={ServerOff}
                title="Automations aren’t available"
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

    return { automations, error, refresh }
}

function AutomationList() {
    const router = useRouter()
    const segments = useSegments()
    const { automations, error, refresh } = useAutomationList()
    const { loaded } = useHomeTimeAndPlace()
    const timezone = loaded?.timezone.timezone ?? null
    const owner = useControllerSession()?.role === 'owner'
    const { devices } = useHomeControl()
    const lookup: TextLookup = {
        deviceName: (deviceId) =>
            devices?.find((device) => device.id === deviceId)?.name ??
            'A Device',
        fields: useStateFieldsIfAny(),
    }
    const newButton = (
        <Button
            icon={Plus}
            onPress={() => router.push(newAutomationSheetHref(segments))}
            title="New Automation"
        />
    )
    const tryAgain = (
        <Button
            onPress={() => void refresh()}
            title="Try again"
            variant="outline"
        />
    )

    return (
        <View className="gap-4">
            {owner && loaded?.timezone.timezone === null ? (
                <View accessibilityLabel="Set up schedules" className="gap-3">
                    <Text className="text-muted-foreground text-sm leading-relaxed">
                        Set the Home timezone so Automations can run at set
                        times. This phone’s timezone is filled in: check it,
                        then save.
                    </Text>
                    <MembershipRoleProvider>
                        <HomeTimeAndPlace />
                    </MembershipRoleProvider>
                </View>
            ) : null}
            {automations === null ? (
                error === null ? (
                    <ReadingAutomations />
                ) : (
                    <View accessibilityRole="alert">
                        <Empty
                            description={error}
                            icon={TriangleAlert}
                            title="Couldn’t load the Automations"
                        >
                            {tryAgain}
                        </Empty>
                    </View>
                )
            ) : null}
            {automations !== null && error !== null ? (
                <Notice
                    description={`These are the last known Automations. ${error}`.trim()}
                    title="Couldn’t update the Automations"
                    tone="destructive"
                >
                    {tryAgain}
                </Notice>
            ) : null}
            {automations === null ? null : automations.length === 0 ? (
                <Empty
                    description="Automations run on the Controller at set times or when a Device changes, even without the internet."
                    icon={Workflow}
                    title="No Automations yet"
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
    timezone,
    lookup,
    onPress,
}: {
    automation: AutomationSummary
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
                    className={
                        automation.enabled
                            ? 'text-primary text-sm'
                            : 'text-muted-foreground text-sm'
                    }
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
                    ? `Last run ${instantText(last.dueAt, timezone)} · ${runResultText(last)}`
                    : 'Never run'}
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
