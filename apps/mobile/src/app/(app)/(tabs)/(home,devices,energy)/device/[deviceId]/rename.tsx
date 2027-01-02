import { useLocalSearchParams } from 'expo-router'

import { RenameDeviceSheet } from '~/components/rename-sheet'
import { useCloseRoute } from '~/components/use-close-route'

export default function RenameDeviceSheetRoute() {
    const { deviceId } = useLocalSearchParams<{ deviceId: string }>()
    const close = useCloseRoute()
    return <RenameDeviceSheet deviceId={deviceId} onClose={close} />
}
