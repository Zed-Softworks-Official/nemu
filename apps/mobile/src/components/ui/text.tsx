import { cn } from '@nemu/ui/lib/utils'
import { Platform, Text as RNText, type TextProps } from 'react-native'

import { manropeFamilyFromClassName } from '~/lib/manrope'

type AppTextProps = TextProps & {
    className?: string
}

const MONOSPACE = Platform.select({
    ios: 'Menlo',
    android: 'monospace',
    default: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
})

function fontFamilyFromClassName(className?: string): string {
    return className && /\bfont-mono\b/.test(className)
        ? MONOSPACE
        : manropeFamilyFromClassName(className)
}

export function Text({ className, style, ...props }: AppTextProps) {
    return (
        <RNText
            className={cn('font-sans text-foreground', className)}
            style={[{ fontFamily: fontFamilyFromClassName(className) }, style]}
            {...props}
        />
    )
}
