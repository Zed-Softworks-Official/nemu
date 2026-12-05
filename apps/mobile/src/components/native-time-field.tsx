import { cn } from '@nemu/ui/lib/utils'
import { TextInput, View } from 'react-native'

import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

export type NativeTimeFieldProps = {
    /** Visible and spoken name of the field. */
    label: string
    /** `time` edits `HH:MM`; `date` edits `YYYY-MM-DD`. */
    mode: 'time' | 'date'
    /** A wall-clock value in the Home timezone, as the wire carries it. */
    value: string
    disabled: boolean
    onChange: (value: string) => void
}

/**
 * Edits a time of day or a calendar date. iOS uses a SwiftUI DatePicker
 * (the `.ios` file); this typed field is the fallback for Android, web and
 * Jest. The editor checks what was typed before it saves.
 */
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
