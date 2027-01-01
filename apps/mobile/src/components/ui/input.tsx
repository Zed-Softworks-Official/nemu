import { cn } from '@nemu/ui/lib/utils'
import { TextInput, type TextInputProps } from 'react-native'

import { colors } from '~/constants/colors'
import { Manrope } from '~/lib/manrope'

export function Input({
    className,
    style,
    editable,
    ...props
}: TextInputProps & { className?: string }) {
    return (
        <TextInput
            className={cn(
                'h-12 rounded-sm border border-input bg-input/30 px-3 text-[16px] text-foreground focus:border-ring',
                editable === false && 'opacity-50',
                className
            )}
            editable={editable}
            placeholderTextColor={colors.mutedForeground}
            style={[{ fontFamily: Manrope.regular }, style]}
            {...props}
        />
    )
}
