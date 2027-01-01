import { AddDeviceSheet } from '~/components/add-device'
import { CameraCodeScanner } from '~/components/camera-code-scanner'
import { useCloseSheet } from '~/components/use-close-sheet'

export default function AddDeviceSheetRoute() {
    const close = useCloseSheet()
    return <AddDeviceSheet onClose={close} Scanner={CameraCodeScanner} />
}
