import { View } from 'react-native'

import { Input } from '~/components/ui/input'
import { Text } from '~/components/ui/text'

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
            <Input
                accessibilityLabel={label}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!disabled}
                keyboardType="numbers-and-punctuation"
                onChangeText={onChange}
                placeholder={mode === 'time' ? 'HH:MM' : 'YYYY-MM-DD'}
                value={value}
            />
        </View>
    )
}
