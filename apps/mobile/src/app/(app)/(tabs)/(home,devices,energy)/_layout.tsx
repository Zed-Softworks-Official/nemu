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

export default function TabStackLayout() {
    return (
        <Stack
            screenOptions={{
                headerShown: false,
                contentStyle: { backgroundColor: 'transparent' },
            }}
        >
            <Stack.Screen name="device/[deviceId]" options={sheetOptions} />
            <Stack.Screen
                name="device/[deviceId]/rename"
                options={sheetOptions}
            />
            <Stack.Screen name="update" options={sheetOptions} />
            <Stack.Screen name="room/[roomId]" options={sheetOptions} />
            <Stack.Screen name="room/[roomId]/rename" options={sheetOptions} />
            <Stack.Screen name="home-timezone" options={sheetOptions} />
            <Stack.Screen name="home-location" options={sheetOptions} />
            <Stack.Screen
                name="settings/controller-address"
                options={sheetOptions}
            />
            <Stack.Screen name="settings/join-wifi" options={sheetOptions} />
            <Stack.Screen name="service-log/[service]" options={sheetOptions} />
            <Stack.Screen
                name="automation/[automationId]"
                options={sheetOptions}
            />
        </Stack>
    )
}
