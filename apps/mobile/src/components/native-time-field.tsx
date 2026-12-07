import { cn } from '@nemu/ui/lib/utils'
import { TextInput, View } from 'react-native'

import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

export type NativeTimeFieldProps = {
    label: string
    mode: 'time' | 'date'
    value: string
    disabled: boolean
    onChange: (value: string) => void
}

export function NativeTimeField({
    label,
    mode,
    value,
    disabled,
    onChange,
}: NativeTimeFieldProps) {
    return (
        <View className="min-w-0 flex-1 gap-1">
            <Text className="text-muted-foreground text-sm">{label}</Text>
            <TextInput
                accessibilityLabel={label}
                autoCapitalize="none"
                autoCorrect={false}
                className={cn(
                    'h-11 rounded-sm border border-border px-3 text-foreground',
                    disabled && 'opacity-50'
                )}
                editable={!disabled}
                keyboardType="numbers-and-punctuation"
                onChangeText={onChange}
                placeholder={mode === 'time' ? 'HH:MM' : 'YYYY-MM-DD'}
                placeholderTextColor={colors.mutedForeground}
                value={value}
            />
        </View>
    )
}
