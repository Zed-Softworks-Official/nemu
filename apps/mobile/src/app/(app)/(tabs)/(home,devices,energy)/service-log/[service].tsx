import { hasServiceLog } from '@nemu/controller/system'
import { useLocalSearchParams } from 'expo-router'

import { ServiceLogSheet } from '~/components/service-log-sheet'
import { useCloseSheet } from '~/components/use-close-sheet'

export default function ServiceLogSheetRoute() {
    const { service } = useLocalSearchParams<{ service: string }>()
    const close = useCloseSheet()
    if (!hasServiceLog(service)) return null
    return <ServiceLogSheet onClose={close} service={service} />
}
