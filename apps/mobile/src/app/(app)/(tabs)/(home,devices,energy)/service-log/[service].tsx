import { hasServiceLog } from '@nemu/controller/system'
import { useLocalSearchParams } from 'expo-router'
import { View } from 'react-native'

import { ServiceLogSheet } from '~/components/service-log-sheet'
import { useCloseSheet } from '~/components/use-close-sheet'

/** One service's Service log, presented by the tab Stack's layout. */
export default function ServiceLogSheetRoute() {
    const { service } = useLocalSearchParams<{ service: string }>()
    const close = useCloseSheet()
    if (!hasServiceLog(service)) return null
    return (
        <View className="flex-1 bg-background">
            <ServiceLogSheet onClose={close} service={service} />
        </View>
    )
}
