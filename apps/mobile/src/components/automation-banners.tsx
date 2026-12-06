import {
    type AttentionDismissalStore,
    attentionBannerText,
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
    const { items, timezone, dismiss } = useAutomationAttention(
        provided ?? fallback
    )
    if (items.length === 0) return null
    return (
        <View className="gap-3">
            {items.map((item) => (
                <Banner
                    item={item}
                    key={attentionItemKey(item) ?? item.kind}
                    onDismiss={() => dismiss(item)}
                    timezone={timezone}
                />
            ))}
        </View>
    )
}

function Banner({
    item,
    timezone,
    onDismiss,
}: {
    item: AttentionItem
    timezone: string | null
    onDismiss: () => void
}) {
    const router = useRouter()
    const segments = useSegments()
    const { title, detail } = attentionBannerText(item, timezone)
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
                        accessibilityLabel={`View: ${title}`}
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
                        accessibilityLabel={`Dismiss: ${title}`}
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
