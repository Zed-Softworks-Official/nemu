import { cn } from '@nemu/ui/lib/utils'
import { type TextInputProps, View } from 'react-native'

import { Input } from '~/components/ui/input'
import { Text } from '~/components/ui/text'

export function Field({
    label,
    className,
    invalid = false,
    ...input
}: TextInputProps & {
    label: string
    className?: string
    invalid?: boolean
}) {
    return (
        <View className={cn('min-w-0 gap-1', className)}>
            <Text className="text-muted-foreground text-sm">{label}</Text>
            <Input
                accessibilityLabel={label}
                className={cn(invalid && 'border-destructive')}
                {...input}
            />
        </View>
    )
}
