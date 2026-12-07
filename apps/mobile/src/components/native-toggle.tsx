import { Switch } from 'react-native'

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
            value={value}
        />
    )
}
