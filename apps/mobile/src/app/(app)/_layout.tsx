import { Drawer } from 'expo-router/drawer'

import { AppDrawerContent } from '~/components/app-drawer-content'
import { HealthAlertTaps } from '~/components/health-alerts'
import { HomeControlProvider } from '~/components/home-control'
import { UpdatingGate } from '~/components/updating-page'

const DRAWER_SCRIM = 'rgba(0, 0, 0, 0.45)'

export default function AppDrawerLayout() {
    return (
        <HomeControlProvider>
            <UpdatingGate>
                <Drawer
                    drawerContent={(props) => <AppDrawerContent {...props} />}
                    screenOptions={{
                        drawerPosition: 'right',
                        headerShown: false,
                        drawerType: 'front',
                        drawerStyle: {
                            width: 304,
                            backgroundColor: 'transparent',
                        },
                        sceneStyle: {
                            backgroundColor: 'transparent',
                        },
                        overlayColor: DRAWER_SCRIM,
                    }}
                >
                    <Drawer.Screen name="(tabs)" />
                </Drawer>
                <HealthAlertTaps />
            </UpdatingGate>
        </HomeControlProvider>
    )
}
