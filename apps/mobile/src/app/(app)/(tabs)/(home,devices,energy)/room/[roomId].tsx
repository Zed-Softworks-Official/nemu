import { useLocalSearchParams } from 'expo-router'

import { RoomSheet } from '~/components/room-sheet'
import { useCloseRoute } from '~/components/use-close-route'

export default function RoomSheetRoute() {
    const { roomId } = useLocalSearchParams<{ roomId: string }>()
    const close = useCloseRoute()
    return <RoomSheet onClose={close} roomId={roomId} />
}
