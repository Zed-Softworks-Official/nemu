import { NativeTabs } from 'expo-router/native-tabs'

import { colors } from '~/constants/colors'

export default function TabsLayout() {
    return (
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
                    md="lightbulb"
                    renderingMode="template"
                    sf="lamp.table.fill"
                />
            </NativeTabs.Trigger>

            <NativeTabs.Trigger name="(energy)">
                <NativeTabs.Trigger.Label>Energy</NativeTabs.Trigger.Label>
                <NativeTabs.Trigger.Icon
                    md="energy"
                    renderingMode="template"
                    sf="bolt.fill"
                />
            </NativeTabs.Trigger>
        </NativeTabs>
    )
}
