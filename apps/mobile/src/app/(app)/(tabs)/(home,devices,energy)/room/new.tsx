import { View } from 'react-native'

import { CreateRoomSheet } from '~/components/room-sheet'
import { useCloseSheet } from '~/components/use-close-sheet'

export default function CreateRoomSheetRoute() {
    const close = useCloseSheet()
    return (
        <View className="flex-1 bg-background">
            <CreateRoomSheet onClose={close} />
        </View>
    )
}
