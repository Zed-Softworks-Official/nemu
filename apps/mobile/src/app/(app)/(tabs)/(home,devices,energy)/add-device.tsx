import { AddDeviceScreen } from '~/components/add-device'
import { CameraCodeScanner } from '~/components/camera-code-scanner'
import { useCloseRoute } from '~/components/use-close-route'

export default function AddDeviceRoute() {
    const close = useCloseRoute()
    return <AddDeviceScreen onClose={close} Scanner={CameraCodeScanner} />
}
