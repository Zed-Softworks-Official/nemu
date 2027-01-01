import { NewAutomationSheet } from '~/components/automation-sheet'
import { useCloseSheet } from '~/components/use-close-sheet'

export default function NewAutomationRoute() {
    return <NewAutomationSheet onClose={useCloseSheet()} />
}
