import { NewAutomationScreen } from '~/components/new-automation-screen'
import { useCloseRoute } from '~/components/use-close-route'

export default function NewAutomationRoute() {
    return <NewAutomationScreen onClose={useCloseRoute()} />
}
