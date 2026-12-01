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

/**
 * App text — Manrope, or the platform monospace family for `font-mono`.
 * Import this instead of react-native's Text.
 *
 * Weights (use either Tailwind weight or font-sans-*):
 * - default / font-normal → regular
 * - font-medium / font-sans-medium → medium
 * - font-semibold / font-sans-semibold → semibold
 * - font-bold / font-sans-bold → bold
 */
export function Text({ className, style, ...props }: AppTextProps) {
    return (
        <RNText
            className={cn('font-sans', className)}
            style={[{ fontFamily: fontFamilyFromClassName(className) }, style]}
            {...props}
        />
    )
}
