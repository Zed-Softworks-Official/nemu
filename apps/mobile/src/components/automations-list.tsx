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
import { useCallback, useEffect, useState } from 'react'
import { Pressable, View } from 'react-native'
import { useHomeControl } from '~/components/home-control'
import { HomeTimeAndPlace } from '~/components/home-time-and-place'
import { MembershipRoleProvider } from '~/components/membership-role'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { errorMessage } from '~/lib/connection'
import { automationSheetHref, newAutomationSheetHref } from '~/lib/tab-routes'

/**
 * The Automations screen's body (NEM-421). Only a Controller that announces
 * `automations` has them; an older one gets a note instead of requests it
 * would refuse. The list mounts afresh on every new session, so a reconnect
 * reads it again.
 */
export function AutomationsBody() {
    const supported = useControllerFeature('automations')
    if (supported === null) return null
    if (!supported) {
        return (
            <Text className="text-muted-foreground">
                This Controller doesn’t run Automations yet. Update it to use
                them.
            </Text>
        )
    }
    return <AutomationList />
}

/** Every Automation, read again whenever one changes or finishes a run. */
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
            setError(errorMessage(cause, 'Could not read the Automations.'))
        }
    }, [listAutomations])

    useEffect(() => {
        void refresh()
        return connection.subscribeEvents((event) => {
            if (rereadsAutomationList(event)) void refresh()
        })
    }, [connection, refresh])

    return { automations, error }
}

function AutomationList() {
    const router = useRouter()
    const segments = useSegments()
    const { automations, error } = useAutomationList()
    const { loaded } = useHomeTimeAndPlace()
    const timezone = loaded?.timezone.timezone ?? null
    // The first time an Owner opens Automations with no Home timezone, the
    // form pre-filled with this phone's timezone; nothing is saved until
    // they save it (story 49).
    const owner = useControllerSession()?.role === 'owner'
    const { devices } = useHomeControl()
    const lookup: TextLookup = {
        deviceName: (deviceId) =>
            devices?.find((device) => device.id === deviceId)?.name ??
            'A Device',
        fields: useStateFieldsIfAny(),
    }

    return (
        <View className="gap-4">
            {owner && loaded?.timezone.timezone === null ? (
                <View accessibilityLabel="Set up schedules" className="gap-3">
                    <Text className="text-muted-foreground">
                        Set the Home timezone so Automations can run at set
                        times. This phone’s timezone is filled in: check it,
                        then save.
                    </Text>
                    <MembershipRoleProvider>
                        <HomeTimeAndPlace />
                    </MembershipRoleProvider>
                </View>
            ) : null}
            {automations !== null && atAutomationLimit(automations.length) ? (
                <Text className="text-muted-foreground">
                    {AUTOMATION_LIMIT_TEXT}
                </Text>
            ) : (
                <View className="flex-row">
                    <Button
                        onPress={() =>
                            router.push(newAutomationSheetHref(segments))
                        }
                        title="New Automation"
                        variant="outline"
                    />
                </View>
            )}
            {error ? (
                <Text accessibilityRole="alert" className="text-destructive">
                    {error}
                </Text>
            ) : null}
            {automations?.length === 0 ? (
                <Text className="text-muted-foreground">
                    No Automations yet. They turn Devices on and off on a
                    schedule, at sunrise or sunset, or when another Device
                    changes.
                </Text>
            ) : null}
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
            className="gap-1 rounded-sm border border-border p-4 active:bg-muted"
            onPress={onPress}
        >
            <View className="flex-row items-center justify-between gap-3">
                <Text className="min-w-0 flex-1 font-semibold text-foreground">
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
            <Text className="text-muted-foreground text-sm">
                {last
                    ? `Last run ${instantText(last.dueAt, timezone)} · ${runResultText(last)}`
                    : 'Not run yet'}
            </Text>
            {automation.needsAttention ? (
                <Text className="text-destructive text-sm">
                    {needsAttentionText(automation.needsAttention)}
                </Text>
            ) : null}
        </Pressable>
    )
}
