import { useLocalSearchParams } from 'expo-router'

import { RoomSheet } from '~/components/room-sheet'
import { useCloseSheet } from '~/components/use-close-sheet'

export default function RoomSheetRoute() {
    const { roomId } = useLocalSearchParams<{ roomId: string }>()
    const close = useCloseSheet()
    return <RoomSheet onClose={close} roomId={roomId} />
}
