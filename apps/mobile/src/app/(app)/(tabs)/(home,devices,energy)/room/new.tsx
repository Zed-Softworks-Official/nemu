import { CreateRoomSheet } from '~/components/room-sheet'
import { useCloseSheet } from '~/components/use-close-sheet'

export default function CreateRoomSheetRoute() {
    const close = useCloseSheet()
    return <CreateRoomSheet onClose={close} />
}
