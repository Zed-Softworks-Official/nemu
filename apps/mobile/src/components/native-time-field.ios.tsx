import { DatePicker, Host } from '@expo/ui/swift-ui'
import {
    accessibilityLabel,
    disabled as disabledModifier,
    labelsHidden,
} from '@expo/ui/swift-ui/modifiers'
import { View } from 'react-native'

import type { NativeTimeFieldProps } from '~/components/native-time-field'
import { Text } from '~/components/ui/text'

const pad = (value: number) => String(value).padStart(2, '0')

/**
 * The wall-clock value as a phone-local Date. Only its fields are read
 * back, so the phone's own timezone never shifts the Home's time.
 */
function toDate(mode: 'time' | 'date', value: string): Date {
    if (mode === 'time') {
        const [hours, minutes] = value.split(':').map(Number)
        return new Date(2000, 0, 1, hours || 0, minutes || 0)
    }
    const [year, month, day] = value.split('-').map(Number)
    return year && month && day ? new Date(year, month - 1, day) : new Date()
}

function fromDate(mode: 'time' | 'date', date: Date): string {
    return mode === 'time'
        ? `${pad(date.getHours())}:${pad(date.getMinutes())}`
        : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** A SwiftUI DatePicker. See `native-time-field.tsx`. */
export function NativeTimeField({
    label,
    mode,
    value,
    disabled,
    onChange,
}: NativeTimeFieldProps) {
    return (
        <View className="min-h-11 flex-1 flex-row items-center justify-between gap-3">
            <Text className="text-muted-foreground text-sm">{label}</Text>
            <Host matchContents>
                <DatePicker
                    displayedComponents={[
                        mode === 'time' ? 'hourAndMinute' : 'date',
                    ]}
                    modifiers={[
                        labelsHidden(),
                        accessibilityLabel(label),
                        disabledModifier(disabled),
                    ]}
                    onDateChange={(date) => {
                        if (!disabled) onChange(fromDate(mode, date))
                    }}
                    selection={toDate(mode, value)}
                    title={label}
                />
            </Host>
        </View>
    )
}
