import { cn } from '@nemu/ui/lib/utils'
import { type LucideIcon, TriangleAlert } from 'lucide-react-native'
import type { ReactNode } from 'react'
import { View } from 'react-native'

import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

type NoticeTone = 'neutral' | 'warning' | 'destructive'

const TONE: Record<NoticeTone, { surface: string; icon: string }> = {
    neutral: {
        surface: 'border-border bg-muted/30',
        icon: colors.mutedForeground,
    },
    warning: {
        surface: 'border-warning/20 bg-warning/5',
        icon: colors.warning,
    },
    destructive: {
        surface: 'border-destructive/20 bg-destructive/5',
        icon: colors.destructive,
    },
}

export function Notice({
    tone = 'neutral',
    icon: Icon = TriangleAlert,
    title,
    description,
    children,
    className,
}: {
    tone?: NoticeTone
    icon?: LucideIcon
    title?: string
    description?: ReactNode
    children?: ReactNode
    className?: string
}) {
    return (
        <View
            accessibilityLiveRegion={
                tone === 'destructive' ? 'assertive' : 'polite'
            }
            accessibilityRole={tone === 'destructive' ? 'alert' : undefined}
            className={cn(
                'flex-row gap-3 rounded-sm border p-4',
                TONE[tone].surface,
                className
            )}
        >
            <Icon color={TONE[tone].icon} size={20} />
            <View className="min-w-0 flex-1 gap-3">
                <View className="gap-1">
                    {title ? (
                        <Text className="font-medium text-sm">{title}</Text>
                    ) : null}
                    {description ? (
                        <Text className="text-muted-foreground text-sm leading-relaxed">
                            {description}
                        </Text>
                    ) : null}
                </View>
                {children ? (
                    <View className="flex-row flex-wrap gap-2">{children}</View>
                ) : null}
            </View>
        </View>
    )
}
