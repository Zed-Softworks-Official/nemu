import { Switch } from 'react-native'

import { colors } from '~/constants/colors'

export type NativeToggleProps = {
    label: string
    value: boolean
    disabled: boolean
    onValueChange: (value: boolean) => void
}

export function NativeToggle({
    label,
    value,
    disabled,
    onValueChange,
}: NativeToggleProps) {
    return (
        <Switch
            accessibilityLabel={label}
            disabled={disabled}
            onValueChange={onValueChange}
            trackColor={{ true: colors.primary }}
            value={value}
        />
    )
}
