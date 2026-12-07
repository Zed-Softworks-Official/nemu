import { Text, TextInput } from 'react-native'

export const Manrope = {
    regular: 'Manrope_400Regular',
    medium: 'Manrope_500Medium',
    semibold: 'Manrope_600SemiBold',
    bold: 'Manrope_700Bold',
} as const

export type ManropeWeight = keyof typeof Manrope

export function manropeFamilyFromClassName(className?: string): string {
    if (!className) return Manrope.regular
    if (
        className.includes('font-sans-bold') ||
        className.includes('font-bold') ||
        /\bfont-extrabold\b/.test(className) ||
        /\bfont-black\b/.test(className)
    ) {
        return Manrope.bold
    }
    if (
        className.includes('font-sans-semibold') ||
        className.includes('font-semibold')
    ) {
        return Manrope.semibold
    }
    if (
        className.includes('font-sans-medium') ||
        className.includes('font-medium')
    ) {
        return Manrope.medium
    }
    return Manrope.regular
}

export function applyManropeDefaults() {
    const base = { fontFamily: Manrope.regular }

    const textDefaults = Text as typeof Text & {
        defaultProps?: { style?: unknown }
    }
    textDefaults.defaultProps = {
        ...textDefaults.defaultProps,
        style: [base, textDefaults.defaultProps?.style],
    }

    const inputDefaults = TextInput as typeof TextInput & {
        defaultProps?: { style?: unknown }
    }
    inputDefaults.defaultProps = {
        ...inputDefaults.defaultProps,
        style: [base, inputDefaults.defaultProps?.style],
    }
}
