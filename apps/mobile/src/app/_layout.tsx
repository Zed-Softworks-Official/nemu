import '~/global.css'
import '~/lib/crypto-polyfill'

import { ClerkProvider } from '@clerk/expo'
import { resourceCache } from '@clerk/expo/resource-cache'
import { tokenCache } from '@clerk/expo/token-cache'
import {
    Manrope_400Regular,
    Manrope_500Medium,
    Manrope_600SemiBold,
    Manrope_700Bold,
    useFonts,
} from '@expo-google-fonts/manrope'
import { DarkTheme, ThemeProvider } from 'expo-router'
import * as SplashScreen from 'expo-splash-screen'
import { useEffect } from 'react'
import { AppRoute } from '~/components/app-route'
import { NemuProvider } from '~/components/nemu-provider'
import { colors } from '~/constants/colors'
import { env } from '~/env'
import { applyManropeDefaults } from '~/lib/manrope'

SplashScreen.preventAutoHideAsync()

const NEMU_THEME = {
    ...DarkTheme,
    colors: {
        ...DarkTheme.colors,
        background: colors.background,
        card: colors.card,
        notification: colors.destructive,
        primary: colors.primary,
        text: colors.foreground,
    },
}

export default function RootLayout() {
    const [fontsLoaded, fontError] = useFonts({
        Manrope_400Regular,
        Manrope_500Medium,
        Manrope_600SemiBold,
        Manrope_700Bold,
    })

    useEffect(() => {
        if (fontsLoaded) {
            applyManropeDefaults()
        }
        if (fontsLoaded || fontError) {
            void SplashScreen.hideAsync()
        }
    }, [fontsLoaded, fontError])

    if (!fontsLoaded && !fontError) {
        return null
    }

    return (
        <ClerkProvider
            __experimental_resourceCache={resourceCache}
            publishableKey={env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY}
            tokenCache={tokenCache}
        >
            <NemuProvider>
                <ThemeProvider value={NEMU_THEME}>
                    <AppRoute />
                </ThemeProvider>
            </NemuProvider>
        </ClerkProvider>
    )
}
