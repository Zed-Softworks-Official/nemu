import {
    type AttentionDismissalStore,
    attentionBannerText,
    attentionItemKey,
    createMemoryAttentionDismissalStore,
    useAutomationAttention,
} from '@nemu/controller'
import type { AttentionItem } from '@nemu/protocol'
import { useRouter, useSegments } from 'expo-router'
import { ClockAlert } from 'lucide-react-native'
import { createContext, useContext, useState } from 'react'
import { View } from 'react-native'

import { Button } from '~/components/ui/button'
import { Notice } from '~/components/ui/notice'
import { automationSheetHref } from '~/lib/tab-routes'

export const AttentionDismissalsContext =
    createContext<AttentionDismissalStore | null>(null)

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
    const [confirming, setConfirming] = useState(false)
    return (
        <View accessibilityLabel={title}>
            <Notice
                description={
                    confirming
                        ? 'This notice won’t come back on this phone. The Automation still shows what happened.'
                        : detail
                }
                icon={item.kind === 'schedulesPaused' ? ClockAlert : undefined}
                title={confirming ? `Dismiss “${title}”?` : title}
                tone="warning"
            >
                {automationId === null ? null : confirming ? (
                    <>
                        <Button
                            accessibilityHint={`Hides “${title}” on this phone`}
                            onPress={onDismiss}
                            size="sm"
                            title="Dismiss"
                            variant="outline"
                        />
                        <Button
                            onPress={() => setConfirming(false)}
                            size="sm"
                            title="Cancel"
                            variant="ghost"
                        />
                    </>
                ) : (
                    <>
                        <Button
                            accessibilityHint="Opens the Automation"
                            accessibilityLabel={`View Automation: ${title}`}
                            onPress={() =>
                                router.push(
                                    automationSheetHref(segments, automationId)
                                )
                            }
                            size="sm"
                            title="View Automation"
                            variant="outline"
                        />
                        <Button
                            accessibilityLabel={`Dismiss: ${title}`}
                            onPress={() => setConfirming(true)}
                            size="sm"
                            title="Dismiss"
                            variant="ghost"
                        />
                    </>
                )}
            </Notice>
        </View>
    )
}
