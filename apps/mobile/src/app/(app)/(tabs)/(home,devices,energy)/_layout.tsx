import { Stack } from 'expo-router'
import type { ComponentProps } from 'react'

import { colors } from '~/constants/colors'

export const unstable_settings = {
    home: { anchor: 'index' },
    devices: { anchor: 'devices' },
    energy: { anchor: 'energy' },
}

const sheetOptions: ComponentProps<typeof Stack.Screen>['options'] = {
    presentation: 'formSheet',
    sheetAllowedDetents: [0.6, 1],
    sheetGrabberVisible: true,
    sheetCornerRadius: 4,
    contentStyle: { backgroundColor: colors.background },
}

const fullSheetOptions: ComponentProps<typeof Stack.Screen>['options'] = {
    ...sheetOptions,
    sheetAllowedDetents: [1],
}

export default function TabStackLayout() {
    return (
        <Stack
            screenOptions={{
                headerShown: false,
                contentStyle: { backgroundColor: 'transparent' },
            }}
        >
            <Stack.Screen name="add-device" options={sheetOptions} />
            <Stack.Screen name="device/[deviceId]" options={sheetOptions} />
            <Stack.Screen name="update" options={sheetOptions} />
            <Stack.Screen name="room/[roomId]" options={sheetOptions} />
            <Stack.Screen name="room/new" options={sheetOptions} />
            <Stack.Screen name="service-log/[service]" options={sheetOptions} />
            <Stack.Screen
                name="automation/[automationId]"
                options={sheetOptions}
            />
            <Stack.Screen name="automation/new" options={fullSheetOptions} />
        </Stack>
    )
}
