import { useIsFocused } from 'expo-router'
import { styled } from 'nativewind'
import { View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { ScreenHeader } from '~/components/screen-header'
import { SystemStatusView } from '~/components/system-status'

const StyledSafeAreaView = styled(SafeAreaView)

export default function SystemScreen() {
    const focused = useIsFocused()
    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1 gap-6 p-8">
                <ScreenHeader title="System" />
                <View className="min-h-0 flex-1">
                    <SystemStatusView active={focused} />
                </View>
            </StyledSafeAreaView>
        </View>
    )
}
