import {
    osFallBackReasonCopy,
    osUpdateResultCopy,
} from '@nemu/controller/update-copy'
import { useUpdates } from '@nemu/controller/updates'
import { useState } from 'react'
import { View } from 'react-native'

import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'

export function OsFallback() {
    const { fallback, dismissFallback } = useUpdates()
    const [open, setOpen] = useState(false)
    if (!fallback) return null
    return (
        <View
            accessibilityRole="alert"
            className="gap-3 rounded-sm border border-warning bg-card p-4"
        >
            <Text className="text-foreground text-sm leading-relaxed">
                {osUpdateResultCopy(fallback)}
            </Text>
            {open && fallback.reason ? (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {osFallBackReasonCopy(fallback.reason)}
                </Text>
            ) : null}
            <View className="flex-row gap-2">
                <Button onPress={dismissFallback} size="sm" title="Dismiss" />
                {fallback.reason ? (
                    <Button
                        accessibilityState={{ expanded: open }}
                        onPress={() => setOpen(!open)}
                        size="sm"
                        title={open ? 'Hide details' : 'Details'}
                        variant="ghost"
                    />
                ) : null}
            </View>
        </View>
    )
}
