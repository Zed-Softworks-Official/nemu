import { styled } from 'nativewind'
import { ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { AutomationsBody } from '~/components/automations-list'
import { ScreenHeader } from '~/components/screen-header'

const StyledSafeAreaView = styled(SafeAreaView)

export default function AutomationsScreen() {
    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1">
                <ScrollView contentContainerClassName="gap-6 p-8">
                    <ScreenHeader title="Automations" />
                    <AutomationsBody />
                </ScrollView>
            </StyledSafeAreaView>
        </View>
    )
}
