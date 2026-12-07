import { useLocalSearchParams } from 'expo-router'
import { View } from 'react-native'

import { AutomationSheet } from '~/components/automation-sheet'
import { useCloseSheet } from '~/components/use-close-sheet'

export default function AutomationSheetRoute() {
    const { automationId } = useLocalSearchParams<{ automationId: string }>()
    const close = useCloseSheet()
    return (
        <View className="flex-1 bg-background">
            <AutomationSheet automationId={automationId} onClose={close} />
        </View>
    )
}
