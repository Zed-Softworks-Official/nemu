import { hasServiceLog } from '@nemu/controller/system'
import { useLocalSearchParams } from 'expo-router'

import { ServiceLogSheet } from '~/components/service-log-sheet'
import { useCloseRoute } from '~/components/use-close-route'

export default function ServiceLogSheetRoute() {
    const { service } = useLocalSearchParams<{ service: string }>()
    const close = useCloseRoute()
    if (!hasServiceLog(service)) return null
    return <ServiceLogSheet onClose={close} service={service} />
}
