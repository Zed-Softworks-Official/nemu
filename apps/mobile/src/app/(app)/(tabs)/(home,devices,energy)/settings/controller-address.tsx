import { ControllerAddressSheet } from '~/components/home-network-settings'
import { useCloseRoute } from '~/components/use-close-route'

export default function ControllerAddressSheetRoute() {
    return <ControllerAddressSheet onClose={useCloseRoute()} />
}
