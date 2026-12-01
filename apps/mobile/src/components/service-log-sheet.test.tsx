import { ControllerProvider } from '@nemu/controller'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import type { SessionRole } from '@nemu/protocol'
import { Slot } from 'expo-router'
import {
    act,
    fireEvent,
    renderRouter,
    screen,
} from 'expo-router/testing-library'
import { StyleSheet } from 'react-native'

// The drawer animates with Reanimated, whose Jest mock can't load under
// Reanimated 4.7. Render its content and scene without the animation.
jest.mock('react-native-drawer-layout', () => {
    const { createContext } = require('react')
    const { View } = require('react-native')
    return {
        Drawer: ({ children }: { children: React.ReactNode }) => (
            <View>{children}</View>
        ),
        DrawerProgressContext: createContext(undefined),
        useDrawerProgress: () => ({ value: 0 }),
    }
})

jest.mock('~/components/home-session', () => ({
    useHomeSession: () => ({
        activeHome: { controllerId: 'lake', name: 'Lake House' },
        clearPairing: () => {},
        switchHome: () => {},
    }),
}))

const TABS = '../app/(app)/(tabs)/(home,devices,energy)'

function lake(role: SessionRole, lanReachable = true): FakeController {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: ['phone-access-client'],
        lanReachable,
        role,
    })
    controller.serviceLog = {
        lines: ['core started', 'listening on :8443'],
        truncated: false,
    }
    return controller
}

async function openSystem(controller: FakeController) {
    const accessClientKeyStore = fakeAccessClientKeyStore({
        [controller.controllerId]: 'phone-access-client',
    })
    const connectors = fakeControllerConnectors(controller)
    const rendered = await renderRouter(
        {
            _layout: () => (
                <ControllerProvider
                    accessClientKeyStore={accessClientKeyStore}
                    connectors={connectors}
                    controllerId={controller.controllerId}
                >
                    <Slot />
                </ControllerProvider>
            ),
            '(app)/_layout': require('../app/(app)/_layout'),
            '(app)/(tabs)/_layout': require('../app/(app)/(tabs)/_layout'),
            '(app)/(tabs)/(home,devices,energy)/_layout': require(
                `${TABS}/_layout`
            ),
            '(app)/(tabs)/(home)/index': () => null,
            '(app)/(tabs)/(devices)/devices': () => null,
            '(app)/(tabs)/(energy)/energy': () => null,
            '(app)/(tabs)/(home,devices,energy)/system': require(
                `${TABS}/system`
            ),
            '(app)/(tabs)/(home,devices,energy)/service-log/[service]': require(
                `${TABS}/service-log/[service]`
            ),
        },
        { initialUrl: '/system' }
    )
    await screen.findByLabelText(/^Core: Up/)
    return rendered
}

const press = (element: Parameters<typeof fireEvent.press>[0]) =>
    act(async () => {
        fireEvent.press(element)
    })

async function openCoreLog(controller: FakeController) {
    const rendered = await openSystem(controller)
    await press(await screen.findByRole('button', { name: /^Core: Up/ }))
    await screen.findByRole('header', { name: 'Core log' })
    return rendered
}

const live = () =>
    screen.findByText('Live: new lines appear as the service writes them.')

const happen = (change: () => void) =>
    act(async () => {
        change()
    })

describe('Service log sheet from the System screen', () => {
    it('opens for an Owner who taps a service that runs as a process', async () => {
        const controller = lake('owner')
        await openSystem(controller)

        await press(await screen.findByRole('button', { name: /^Core: Up/ }))

        expect(
            await screen.findByRole('header', { name: 'Core log' })
        ).toBeTruthy()
        expect(await screen.findByText('listening on :8443')).toBeTruthy()
        expect(controller.serviceLogTailRequests).toEqual([
            { via: 'lan', service: 'core' },
        ])
    })

    it('shows log lines in a monospace font', async () => {
        await openCoreLog(lake('owner'))

        const line = await screen.findByText('listening on :8443')

        expect(StyleSheet.flatten(line.props.style).fontFamily).toBe('Menlo')
    })

    it('opens for every service that runs as a process, and only those', async () => {
        const controller = lake('owner')
        controller.systemStatus.services.push(
            {
                service: 'updater',
                status: 'up',
                level: 'ok',
                since: '2026-11-30T12:00:00Z',
            },
            {
                service: 'wifi',
                status: 'up',
                level: 'ok',
                since: '2026-11-30T12:00:00Z',
            }
        )
        await openSystem(controller)

        for (const name of [
            'Core',
            'PostgreSQL',
            'MQTT broker',
            'Zigbee',
            'Matter adapter',
            'Updater',
        ]) {
            expect(
                screen.getByRole('button', { name: new RegExp(`^${name}: `) })
            ).toBeTruthy()
        }
        for (const name of ['Relay link', 'Wi-Fi adapter', 'CPU']) {
            expect(screen.getByLabelText(new RegExp(`^${name}: `))).toBeTruthy()
            expect(
                screen.queryByRole('button', {
                    name: new RegExp(`^${name}: `),
                })
            ).toBeNull()
        }
    })

    it('opens for no service when a Member taps it', async () => {
        const controller = lake('member')
        await openSystem(controller)

        await press(screen.getByLabelText(/^Core: Up/))

        expect(screen.queryByRole('button', { name: /^Core: Up/ })).toBeNull()
        expect(screen.queryByRole('header', { name: 'Core log' })).toBeNull()
        expect(controller.serviceLogTailRequests).toEqual([])
        expect(controller.serviceLogRequests).toEqual([])
    })

    it('ends the tail when the sheet closes', async () => {
        const controller = lake('owner')
        await openCoreLog(controller)
        await live()

        for (let opened = 1; opened <= 4; opened++) {
            await press(screen.getByRole('button', { name: 'Done' }))
            await press(
                await screen.findByRole('button', { name: /^Core: Up/ })
            )
            await live()
        }

        expect(controller.serviceLogTailRequests).toHaveLength(5)
        expect(
            screen.queryByText('Four live tails are already open')
        ).toBeNull()
    })
})

describe('Service log sheet on the Home network', () => {
    it('adds lines as the service writes them', async () => {
        const controller = lake('owner')
        await openCoreLog(controller)
        await live()

        await happen(() => controller.appendServiceLog('zigbee joined'))

        expect(await screen.findByText('zigbee joined')).toBeTruthy()
        expect(screen.getByText('core started')).toBeTruthy()
    })

    it('keeps lines that arrive with the tail start', async () => {
        const controller = lake('owner')
        controller.serviceLogTailBurst = { lines: ['zigbee joined'] }
        await openCoreLog(controller)
        await live()

        expect(await screen.findByText('zigbee joined')).toBeTruthy()
        expect(screen.getByText('core started')).toBeTruthy()
    })

    it('freezes when the tail ends as it starts', async () => {
        const controller = lake('owner')
        controller.serviceLogTailBurst = {
            lines: ['last words'],
            end: 'closed',
        }
        await openCoreLog(controller)

        expect(await screen.findByText('Live tail ended')).toBeTruthy()
        expect(screen.getByText('last words')).toBeTruthy()
    })

    it('freezes with “Live tail needs the Home network” when LAN is lost', async () => {
        const controller = lake('owner')
        await openCoreLog(controller)
        await live()

        await happen(() => controller.loseLan())
        await happen(() => controller.appendServiceLog('after LAN was lost'))

        expect(
            await screen.findByText('Live tail needs the Home network')
        ).toBeTruthy()
        expect(screen.getByText('listening on :8443')).toBeTruthy()
        expect(screen.queryByText('after LAN was lost')).toBeNull()
        expect(
            screen.queryByText(
                'Live: new lines appear as the service writes them.'
            )
        ).toBeNull()
        expect(controller.serviceLogRequests).toEqual([])
    })

    it.each([
        ['idle', 'Live tail stopped'],
        ['closed', 'Live tail ended'],
    ] as const)('freezes when Core ends the tail as %s', async (reason, title) => {
        const controller = lake('owner')
        await openCoreLog(controller)
        await live()

        await happen(() => controller.endServiceLogTailsFromCore(reason))
        await happen(() => controller.appendServiceLog('after the end'))

        expect(await screen.findByText(title)).toBeTruthy()
        expect(screen.getByText('listening on :8443')).toBeTruthy()
        expect(screen.queryByText('after the end')).toBeNull()
    })

    it('reads a snapshot while the LAN socket reconnects, and tails once it reopens', async () => {
        const controller = lake('owner')
        await openSystem(controller)
        await happen(() => controller.dropLanSocket())
        await press(await screen.findByRole('button', { name: /^Core: Up/ }))

        expect(await screen.findByText('listening on :8443')).toBeTruthy()
        expect(screen.getByText('Live tail is reconnecting')).toBeTruthy()
        expect(
            screen.queryByText('Live tail needs the Home network')
        ).toBeNull()
        expect(controller.serviceLogRequests).toEqual([
            { via: 'lan', service: 'core' },
        ])

        await happen(() => controller.reopenLanSocket())
        expect(controller.serviceLogTailRequests).toEqual([])
        await press(screen.getByRole('button', { name: 'Try again' }))

        expect(await live()).toBeTruthy()
        expect(
            controller.serviceLogTailRequests.map((request) => request.via)
        ).toEqual(['lan'])
    })

    it('says when the snapshot left older lines out', async () => {
        const controller = lake('owner')
        controller.serviceLog = { lines: ['the newest line'], truncated: true }
        await openCoreLog(controller)

        expect(
            await screen.findByText('Older lines were left out')
        ).toBeTruthy()
        expect(screen.getByText('the newest line')).toBeTruthy()
    })

    it('says when the Controller already runs four tails', async () => {
        const controller = lake('owner')
        const listener = { onLine: () => {}, onEnd: () => {} }
        const lan = controller.createTransport('lan', 'phone-access-client')
        await lan.connect()
        for (let i = 0; i < 4; i++) {
            await lan.tailServiceLog({ service: 'zigbee' }, listener)
        }
        await openCoreLog(controller)

        expect(
            await screen.findByText('Four live tails are already open')
        ).toBeTruthy()
    })

    it('says the Log reader failed, not the service', async () => {
        const controller = lake('owner')
        controller.logReaderAvailable = false
        await openCoreLog(controller)

        expect(
            await screen.findByText("The Log reader can't be reached")
        ).toBeTruthy()
        expect(
            screen.getByText(/this says nothing about Core itself/)
        ).toBeTruthy()
    })
})

describe('Service log sheet over the Relay', () => {
    it('shows a snapshot and starts no tail', async () => {
        const controller = lake('owner', false)
        controller.serviceLog = { lines: ['from the Relay'], truncated: true }
        await openCoreLog(controller)

        expect(await screen.findByText('from the Relay')).toBeTruthy()
        expect(
            screen.getByText('Live tail needs the Home network')
        ).toBeTruthy()
        expect(screen.getByText('Older lines were left out')).toBeTruthy()
        expect(controller.serviceLogRequests).toEqual([
            { via: 'relay', service: 'core' },
        ])
        expect(controller.serviceLogTailRequests).toEqual([])
    })
})
