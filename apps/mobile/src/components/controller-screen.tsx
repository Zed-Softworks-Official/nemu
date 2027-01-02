import { styled } from 'nativewind'
import type { ReactNode } from 'react'
import { ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { ConnectionNotice } from '~/components/connection-notice'
import { ScreenHeader } from '~/components/screen-header'

const StyledSafeAreaView = styled(SafeAreaView)

export function ControllerScreen({
    title,
    missing,
    children,
}: {
    title: string
    missing?: string
    children: ReactNode
}) {
    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1">
                <ScrollView
                    automaticallyAdjustKeyboardInsets
                    contentContainerClassName="gap-6 p-8"
                    keyboardShouldPersistTaps="handled"
                >
                    <ScreenHeader title={title} />
                    <ConnectionNotice missing={missing} />
                    {children}
                </ScrollView>
            </StyledSafeAreaView>
        </View>
    )
}
