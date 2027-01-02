import { JoinWifiSheet } from '~/components/join-wifi-sheet'
import { useCloseRoute } from '~/components/use-close-route'

export default function JoinWifiSheetRoute() {
    return <JoinWifiSheet onClose={useCloseRoute()} />
}
