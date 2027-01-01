import { useLocalSearchParams } from 'expo-router'

import { AutomationSheet } from '~/components/automation-sheet'
import { useCloseSheet } from '~/components/use-close-sheet'

export default function AutomationSheetRoute() {
    const { automationId } = useLocalSearchParams<{ automationId: string }>()
    const close = useCloseSheet()
    return <AutomationSheet automationId={automationId} onClose={close} />
}
