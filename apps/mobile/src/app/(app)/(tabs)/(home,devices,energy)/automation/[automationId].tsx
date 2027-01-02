import { useLocalSearchParams } from 'expo-router'

import { AutomationSheet } from '~/components/automation-sheet'
import { useCloseRoute } from '~/components/use-close-route'

export default function AutomationSheetRoute() {
    const { automationId } = useLocalSearchParams<{ automationId: string }>()
    const close = useCloseRoute()
    return <AutomationSheet automationId={automationId} onClose={close} />
}
