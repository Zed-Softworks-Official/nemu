import type { Confirmation as ConfirmationCopy } from '@nemu/controller'
import type { ComponentProps, ReactNode } from 'react'
import { View } from 'react-native'

import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Text } from '~/components/ui/text'

export function Confirmation({
    copy,
    busy = false,
    disabled = false,
    variant = 'destructive',
    confirmLabel,
    onConfirm,
    onCancel,
    children,
}: {
    copy: ConfirmationCopy
    busy?: boolean
    disabled?: boolean
    variant?: ComponentProps<typeof Button>['variant']
    confirmLabel?: string
    onConfirm: () => void
    onCancel: () => void
    children?: ReactNode
}) {
    return (
        <Card className="gap-3">
            <View className="gap-1">
                <Text
                    accessibilityRole="header"
                    className="font-medium text-base"
                >
                    {copy.title}
                </Text>
                <Text
                    accessibilityLiveRegion="polite"
                    className="text-muted-foreground text-sm leading-relaxed"
                >
                    {copy.body}
                </Text>
            </View>
            {children}
            <View className="flex-row flex-wrap gap-2">
                <Button
                    accessibilityLabel={confirmLabel}
                    busy={busy}
                    disabled={disabled || busy}
                    onPress={onConfirm}
                    title={busy ? copy.busy : copy.action}
                    variant={variant}
                />
                <Button
                    disabled={busy}
                    onPress={onCancel}
                    title="Cancel"
                    variant="ghost"
                />
            </View>
        </Card>
    )
}
