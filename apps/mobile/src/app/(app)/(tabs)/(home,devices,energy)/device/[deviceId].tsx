import { useLocalSearchParams } from 'expo-router'

import { DeviceSheet } from '~/components/device-sheet'
import { useCloseSheet } from '~/components/use-close-sheet'

export default function DeviceSheetRoute() {
    const { deviceId } = useLocalSearchParams<{ deviceId: string }>()
    const close = useCloseSheet()
    return <DeviceSheet deviceId={deviceId} onClose={close} />
}
