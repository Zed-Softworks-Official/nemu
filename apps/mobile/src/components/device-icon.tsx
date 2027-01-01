import type { DeviceKind } from '@nemu/controller'
import {
    Lightbulb,
    type LucideIcon,
    Radio,
    Thermometer,
    Unplug,
} from 'lucide-react-native'
import { View } from 'react-native'

import { colors } from '~/constants/colors'

const ICON: Record<DeviceKind, LucideIcon> = {
    light: Lightbulb,
    climate: Thermometer,
    outlet: Unplug,
    sensor: Radio,
    other: Radio,
}

export function DeviceIconTile({
    kind,
    lit = false,
}: {
    kind: DeviceKind
    lit?: boolean
}) {
    const Icon = ICON[kind]
    return (
        <View
            className={
                lit
                    ? 'size-10 items-center justify-center rounded-sm bg-primary'
                    : 'size-10 items-center justify-center rounded-sm bg-muted'
            }
        >
            <Icon
                color={lit ? colors.primaryForeground : colors.mutedForeground}
                size={20}
            />
        </View>
    )
}
