import { Host, Toggle } from '@expo/ui/swift-ui'
import {
    accessibilityLabel,
    disabled as disabledModifier,
    labelsHidden,
    tint,
} from '@expo/ui/swift-ui/modifiers'
import { useState } from 'react'
import { View } from 'react-native'

import type { NativeToggleProps } from '~/components/native-toggle'
import { colors } from '~/constants/colors'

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
                <Toggle
                    isOn={value}
                    label={label}
                    modifiers={[
                        labelsHidden(),
                        accessibilityLabel(label),
                        disabledModifier(disabled),
                        tint(colors.primary),
                    ]}
                    onIsOnChange={(next) => {
                        setGeneration((current) => current + 1)
                        if (!disabled) onValueChange(next)
                    }}
                />
            </Host>
        </View>
    )
}
