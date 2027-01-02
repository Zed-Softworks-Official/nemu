import { ControllerProvider } from '@nemu/controller'
import {
    type FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import { Slot } from 'expo-router'
import { act, renderRouter } from 'expo-router/testing-library'
import type { ReactNode } from 'react'
import { Text } from 'react-native'

import { FallbackDismissalsContext } from '~/components/updating-page'
import {
    createSecureFallbackDismissalStore,
    createSecureUpdateMemoryStore,
} from '~/lib/secure-credential-store'

const TABS = '../app/(app)/(tabs)/(home,devices,energy)'

export function updatesRoutes(
    controller: FakeController,
    besideApp?: ReactNode
) {
    const accessClientKeyStore = fakeAccessClientKeyStore({
        [controller.controllerId]: 'phone-access-client',
    })
    const connectors = fakeControllerConnectors(controller)
    const updateMemoryStore = createSecureUpdateMemoryStore('account')
    const dismissals = createSecureFallbackDismissalStore('account')
    return {
        _layout: () => (
            <FallbackDismissalsContext.Provider value={dismissals}>
                <ControllerProvider
                    accessClientKeyStore={accessClientKeyStore}
                    connectors={connectors}
                    controllerId={controller.controllerId}
                    updateMemoryStore={updateMemoryStore}
                >
                    {besideApp}
                    <Slot />
                </ControllerProvider>
            </FallbackDismissalsContext.Provider>
        ),
        '(app)/_layout': require('../app/(app)/_layout'),
        '(app)/(tabs)/_layout': require('../app/(app)/(tabs)/_layout'),
        '(app)/(tabs)/(home,devices,energy)/_layout': require(
            `${TABS}/_layout`
        ),
        '(app)/(tabs)/(home)/index': () => <Text>Home screen</Text>,
        '(app)/(tabs)/(devices)/devices': () => null,
        '(app)/(tabs)/(energy)/energy': () => null,
        '(app)/(tabs)/(home,devices,energy)/settings': require(
            `${TABS}/settings`
        ),
        '(app)/(tabs)/(home,devices,energy)/settings/join-wifi': require(
            `${TABS}/settings/join-wifi`
        ),
        '(app)/(tabs)/(home,devices,energy)/system': require(`${TABS}/system`),
        '(app)/(tabs)/(home,devices,energy)/update': require(`${TABS}/update`),
    }
}

export const pass = (ms = 5_000) =>
    act(async () => {
        await jest.advanceTimersByTimeAsync(ms)
    })

export async function openApp(controller: FakeController, url = '/') {
    const rendered = await renderRouter(updatesRoutes(controller), {
        initialUrl: url,
    })
    await pass(0)
    return rendered
}
