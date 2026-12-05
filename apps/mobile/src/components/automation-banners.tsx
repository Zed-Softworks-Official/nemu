import {
    type AttentionDismissalStore,
    attentionItemKey,
    createMemoryAttentionDismissalStore,
    useAutomationAttention,
} from '@nemu/controller'
import type { AttentionItem } from '@nemu/protocol'
import { useRouter, useSegments } from 'expo-router'
import { createContext, useContext, useState } from 'react'
import { View } from 'react-native'

import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { needsAttentionText, runResultText } from '~/lib/automation-text'
import { automationSheetHref } from '~/lib/tab-routes'

/**
 * Where this phone keeps the banners its viewer dismissed. The signed-in
 * app provides one per account; without one, dismissals last until the
 * banners unmount.
 */
export const AttentionDismissalsContext =
    createContext<AttentionDismissalStore | null>(null)

/**
 * Home-wide banners for Automations that went wrong (NEM-422): failed or
 * skipped runs, Automations needing attention, and, for Owners, schedules
 * paused by an untrustworthy clock. Hidden on a Controller without
 * Automations.
 */
export function AutomationBanners() {
    const provided = useContext(AttentionDismissalsContext)
    const [fallback] = useState(createMemoryAttentionDismissalStore)
    const { items, dismiss } = useAutomationAttention(provided ?? fallback)
    if (items.length === 0) return null
    return (
        <View className="gap-3">
            {items.map((item) => (
                <Banner
                    item={item}
                    key={attentionItemKey(item) ?? item.kind}
                    onDismiss={() => dismiss(item)}
                />
            ))}
        </View>
    )
}

function Banner({
    item,
    onDismiss,
}: {
    item: AttentionItem
    onDismiss: () => void
}) {
    const router = useRouter()
    const segments = useSegments()
    const { title, detail } = bannerText(item)
    const automationId = 'automationId' in item ? item.automationId : null
    return (
        <View
            accessibilityLabel={title}
            accessibilityRole="alert"
            className="gap-3 rounded-sm border border-warning/40 bg-warning/10 p-4"
        >
            <View className="gap-1">
                <Text className="font-medium text-foreground">{title}</Text>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {detail}
                </Text>
            </View>
            {automationId ? (
                <View className="flex-row gap-2">
                    <Button
                        accessibilityHint="Opens the Automation"
                        onPress={() =>
                            router.push(
                                automationSheetHref(segments, automationId)
                            )
                        }
                        size="sm"
                        title="View"
                        variant="outline"
                    />
                    <Button
                        accessibilityHint={`Hides “${title}” on this phone`}
                        onPress={onDismiss}
                        size="sm"
                        title="Dismiss"
                        variant="ghost"
                    />
                </View>
            ) : null}
        </View>
    )
}

function bannerText(item: AttentionItem): { title: string; detail: string } {
    switch (item.kind) {
        case 'schedulesPaused':
            return {
                title: 'Schedules are paused',
                detail: `The Controller’s clock isn’t synchronized, so Automations won’t run on their schedules until it is. Check that the Controller is online.${
                    item.since ? ` Paused since ${sinceText(item.since)}.` : ''
                }`,
            }
        case 'runFailed':
            return item.outcome === 'failed'
                ? {
                      title: `${item.automationName} failed`,
                      detail: 'Its last run failed: none of its Devices did what it asked.',
                  }
                : {
                      title: `${item.automationName} partly failed`,
                      detail: 'Its last run partly failed: some of its Devices didn’t do what it asked.',
                  }
        case 'runSkipped':
            return {
                title: `${item.automationName} was skipped`,
                detail: `${runResultText({
                    id: item.runId,
                    dueAt: item.at,
                    ranAt: null,
                    result: 'skipped',
                    skipReason: item.skipReason,
                    outcome: null,
                })}.`,
            }
        case 'needsAttention':
            return {
                title: `${item.automationName} needs attention`,
                detail: `${needsAttentionText(item.needsAttention)}. Edit it to fix.`,
            }
    }
}

/** When the pause began, in this phone's time. */
function sinceText(instant: string): string {
    return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
    }).format(new Date(instant))
}
