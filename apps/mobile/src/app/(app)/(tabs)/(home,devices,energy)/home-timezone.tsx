import { HomeTimezoneSheet } from '~/components/home-time-and-place-sheets'
import { useCloseRoute } from '~/components/use-close-route'

export default function HomeTimezoneSheetRoute() {
    return <HomeTimezoneSheet onClose={useCloseRoute()} />
}
