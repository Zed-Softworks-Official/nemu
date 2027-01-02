import { cn } from '@nemu/ui/lib/utils'
import { type LucideIcon, TriangleAlert } from 'lucide-react-native'
import type { ReactNode } from 'react'
import { ActivityIndicator, View, type ViewProps } from 'react-native'

import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { useSpokenAlert } from '~/lib/use-spoken-alert'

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

const WARNING_SETTLES_MS = 1_000

export function Notice({
    tone = 'neutral',
    icon: Icon = TriangleAlert,
    busy = false,
    title,
    description,
    children,
    className,
    announce = true,
    accessibilityLiveRegion = tone === 'destructive' ? 'assertive' : 'polite',
}: {
    tone?: NoticeTone
    icon?: LucideIcon
    busy?: boolean
    title?: string
    description?: ReactNode
    children?: ReactNode
    className?: string
    announce?: boolean
    accessibilityLiveRegion?: ViewProps['accessibilityLiveRegion']
}) {
    useSpokenAlert(
        announce && tone !== 'neutral',
        [title, typeof description === 'string' ? description : null],
        tone === 'warning' ? WARNING_SETTLES_MS : 0
    )

    return (
        <View
            accessibilityLiveRegion={accessibilityLiveRegion}
            accessibilityRole={tone === 'destructive' ? 'alert' : undefined}
            className={cn(
                'flex-row gap-3 rounded-sm border p-4',
                TONE[tone].surface,
                className
            )}
        >
            {busy ? (
                <ActivityIndicator color={TONE[tone].icon} size="small" />
            ) : (
                <Icon color={TONE[tone].icon} size={20} />
            )}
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
