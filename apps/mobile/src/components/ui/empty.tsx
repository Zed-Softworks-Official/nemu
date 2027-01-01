import type { LucideIcon } from 'lucide-react-native'
import type { ReactNode } from 'react'
import { View } from 'react-native'

import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

export function Empty({
    icon: Icon,
    title,
    description,
    children,
}: {
    icon: LucideIcon
    title: string
    description?: string
    children?: ReactNode
}) {
    return (
        <View className="items-center gap-4 p-6">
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
