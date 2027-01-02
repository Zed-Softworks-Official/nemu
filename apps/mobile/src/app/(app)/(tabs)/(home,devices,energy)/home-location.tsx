import { HomeLocationSheet } from '~/components/home-time-and-place-sheets'
import { useCloseRoute } from '~/components/use-close-route'

export default function HomeLocationSheetRoute() {
    return <HomeLocationSheet onClose={useCloseRoute()} />
}
