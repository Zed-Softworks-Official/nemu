import { NativeTabs } from 'expo-router/native-tabs'

import { ControllerNetworkProvider } from '~/components/controller-network'
import { colors } from '~/constants/colors'

export default function TabsLayout() {
    return (
        <ControllerNetworkProvider>
            <NativeTabs
                backgroundColor={colors.background}
                indicatorColor={colors.accent}
                tintColor={colors.primary}
            >
                <NativeTabs.Trigger name="(home)">
                    <NativeTabs.Trigger.Label>Home</NativeTabs.Trigger.Label>
                    <NativeTabs.Trigger.Icon
                        md="home"
                        renderingMode="template"
                        sf="house.fill"
                    />
                </NativeTabs.Trigger>

                <NativeTabs.Trigger name="(devices)">
                    <NativeTabs.Trigger.Label>Devices</NativeTabs.Trigger.Label>
                    <NativeTabs.Trigger.Icon
                        md="table_lamp"
                        renderingMode="template"
                        sf="lamp.table.fill"
                    />
                </NativeTabs.Trigger>

                <NativeTabs.Trigger name="(energy)">
                    <NativeTabs.Trigger.Label>Energy</NativeTabs.Trigger.Label>
                    <NativeTabs.Trigger.Icon
                        md="bolt"
                        renderingMode="template"
                        sf="bolt.fill"
                    />
                </NativeTabs.Trigger>
            </NativeTabs>
        </ControllerNetworkProvider>
    )
}
