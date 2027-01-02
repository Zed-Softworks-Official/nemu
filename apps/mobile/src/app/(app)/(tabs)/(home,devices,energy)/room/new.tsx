import { NewRoomScreen } from '~/components/new-room-screen'
import { useCloseRoute } from '~/components/use-close-route'

export default function NewRoomRoute() {
    const close = useCloseRoute()
    return <NewRoomScreen onClose={close} />
}
