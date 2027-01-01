import { Host, Switch } from '@expo/ui/jetpack-compose'
import { semantics } from '@expo/ui/jetpack-compose/modifiers'
import { useState } from 'react'
import { View } from 'react-native'

import type { NativeToggleProps } from '~/components/native-toggle'
import { colors } from '~/constants/colors'

const SWITCH_COLORS = {
    checkedThumbColor: colors.foreground,
    checkedTrackColor: colors.primary,
    checkedBorderColor: colors.primary,
    uncheckedThumbColor: colors.foreground,
    uncheckedTrackColor: colors.muted,
    uncheckedBorderColor: colors.muted,
    disabledCheckedThumbColor: colors.mutedForeground,
    disabledCheckedTrackColor: `${colors.primary}80`,
    disabledCheckedBorderColor: 'transparent',
    disabledUncheckedThumbColor: colors.mutedForeground,
    disabledUncheckedTrackColor: colors.muted,
    disabledUncheckedBorderColor: colors.muted,
} as const

export function NativeToggle({
    label,
    value,
    disabled,
    onValueChange,
}: NativeToggleProps) {
    const [generation, setGeneration] = useState(0)
    return (
        <View onStartShouldSetResponder={() => true}>
            <Host key={generation} matchContents>
                <Switch
                    colors={SWITCH_COLORS}
                    enabled={!disabled}
                    modifiers={[semantics({ contentDescription: label })]}
                    onCheckedChange={(next) => {
                        setGeneration((current) => current + 1)
                        if (!disabled) onValueChange(next)
                    }}
                    value={value}
                />
            </Host>
        </View>
    )
}
