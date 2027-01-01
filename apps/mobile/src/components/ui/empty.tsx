import { type LucideIcon, TriangleAlert } from 'lucide-react-native'
import type { ReactNode } from 'react'
import { View } from 'react-native'

import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { useSpokenAlert } from '~/lib/use-spoken-alert'

export function Empty({
    icon,
    failed = false,
    title,
    description,
    children,
}: {
    title: string
    description?: string
    children?: ReactNode
} & (
    | { failed: true; icon?: LucideIcon }
    | { failed?: false; icon: LucideIcon }
)) {
    const Icon = icon ?? TriangleAlert
    useSpokenAlert(failed, [title, description])
    return (
        <View
            accessibilityLiveRegion={failed ? 'assertive' : undefined}
            accessibilityRole={failed ? 'alert' : undefined}
            className="items-center gap-4 p-6"
        >
            <View className="size-10 items-center justify-center rounded-sm bg-muted">
                <Icon color={colors.mutedForeground} size={20} />
            </View>
            <View className="items-center gap-1">
                <Text className="text-center font-medium text-lg">{title}</Text>
                {description ? (
                    <Text className="text-center text-muted-foreground text-sm leading-relaxed">
                        {description}
                    </Text>
                ) : null}
            </View>
            {children}
        </View>
    )
}
