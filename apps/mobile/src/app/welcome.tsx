import { useHostedAuth } from '@clerk/expo/hosted-auth'
import nemuLogo from '@nemu/assets/logos/logo-dark.png'
import { failureTitle } from '@nemu/controller'
import { Image } from 'expo-image'
import { styled } from 'nativewind'
import { useState } from 'react'
import { View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { Button } from '~/components/ui/button'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { errorMessage } from '~/lib/connection'

const StyledSafeAreaView = styled(SafeAreaView)
const StyledImage = styled(Image)

type Mode = 'sign-in' | 'sign-up'

const FAILED: Record<Mode, string> = {
    'sign-in': failureTitle.signIn,
    'sign-up': failureTitle.signUp,
}

const NO_REASON = 'Check this phone’s internet connection, then try again.'

export default function Welcome() {
    const { startHostedAuth } = useHostedAuth()

    const [running, setRunning] = useState<Mode | null>(null)
    const [failure, setFailure] = useState<{
        mode: Mode
        message: string
    } | null>(null)
    const busy = running !== null

    const handleAuth = async (mode: Mode) => {
        setRunning(mode)
        setFailure(null)
        try {
            const { authSessionResult } = await startHostedAuth({ mode })
            if (authSessionResult === null) {
                setFailure({ mode, message: NO_REASON })
            }
        } catch (error) {
            console.error(error)
            setFailure({ mode, message: errorMessage(error, NO_REASON) })
        } finally {
            setRunning(null)
        }
    }

    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1 items-center justify-center gap-56 px-4">
                <View className="w-full max-w-sm items-start px-4">
                    <StyledImage
                        className="-mb-8 size-48"
                        contentFit="contain"
                        source={nemuLogo}
                    />
                    <Text
                        accessibilityRole="header"
                        className="font-semibold text-3xl"
                    >
                        Control everything.{'\n'}
                        <Text className="font-semibold text-3xl text-primary">
                            Share nothing.
                        </Text>
                    </Text>
                </View>
                <View className="w-full max-w-sm flex-col gap-4 px-4">
                    {failure ? (
                        <Notice
                            description={failure.message}
                            title={FAILED[failure.mode]}
                            tone="destructive"
                        />
                    ) : null}
                    <Button
                        busy={running === 'sign-in'}
                        disabled={busy}
                        onPress={() => void handleAuth('sign-in')}
                        title={
                            running === 'sign-in' ? 'Signing in…' : 'Sign in'
                        }
                    />
                    <Button
                        busy={running === 'sign-up'}
                        disabled={busy}
                        onPress={() => void handleAuth('sign-up')}
                        title={
                            running === 'sign-up' ? 'Signing up…' : 'Sign up'
                        }
                        variant="outline"
                    />
                </View>
            </StyledSafeAreaView>
        </View>
    )
}
