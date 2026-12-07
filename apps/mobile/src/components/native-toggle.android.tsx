import { Host, Switch } from '@expo/ui/jetpack-compose'
import { semantics } from '@expo/ui/jetpack-compose/modifiers'
import { useState } from 'react'
import { View } from 'react-native'

import type { NativeToggleProps } from '~/components/native-toggle'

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
