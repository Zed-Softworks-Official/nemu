import { useLocalSearchParams } from 'expo-router'

import { DeviceSheet } from '~/components/device-sheet'
import { useCloseRoute } from '~/components/use-close-route'

export default function DeviceSheetRoute() {
    const { deviceId } = useLocalSearchParams<{ deviceId: string }>()
    const close = useCloseRoute()
    return <DeviceSheet deviceId={deviceId} onClose={close} />
}
