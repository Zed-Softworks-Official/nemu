import { useLocalSearchParams } from 'expo-router'

import { RenameRoomSheet } from '~/components/rename-sheet'
import { useCloseRoute } from '~/components/use-close-route'

export default function RenameRoomSheetRoute() {
    const { roomId } = useLocalSearchParams<{ roomId: string }>()
    const close = useCloseRoute()
    return <RenameRoomSheet onClose={close} roomId={roomId} />
}
