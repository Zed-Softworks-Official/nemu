import {
    type ControllerConnectors,
    ControllerProvider,
    useController,
} from '@nemu/controller'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import type { CapabilityCurrentState, Device } from '@nemu/protocol'
import {
    act,
    render,
    screen,
    waitFor,
    within,
} from '@testing-library/react-native'
import { useEffect } from 'react'

import { DevicesView, RoomsView } from '~/components/control-surface'
import { HomeControlProvider } from '~/components/home-control'

const LAMP: Device = {
    id: 'lamp',
    name: 'Reading Lamp',
    type: 'light',
    protocol: 'zigbee',
    externalId: 'lamp-ext',
    roomId: 'living',
    online: true,
    state: { state: 'ON', brightness: 127 },
}
const PLUG: Device = {
    id: 'plug',
    name: 'Desk Plug',
    type: 'switch',
    protocol: 'zigbee',
    externalId: 'plug-ext',
    roomId: null,
    online: false,
    state: { state: 'OFF' },
}

function capability(
    overrides: Omit<Partial<CapabilityCurrentState>, 'capabilityId'> & {
        capabilityId: string
    }
): CapabilityCurrentState {
    return {
        device: { protocol: 'zigbee', externalId: 'lamp-ext' },
        physicalScope: { kind: 'device' },
        kind: 'power',
        value: { value: 125, scale: 1 },
        availability: { status: 'available' },
        revision: 1,
        ...overrides,
    } as unknown as CapabilityCurrentState
}

let reprobe: () => Promise<void>

function CaptureReprobe() {
    const controller = useController()
    useEffect(() => {
        reprobe = controller.reprobe
    }, [controller])
    return null
}

async function renderSurface(
    controller: FakeController,
    view: React.ReactNode = <RoomsView />,
    connectors: ControllerConnectors = fakeControllerConnectors(controller)
) {
    const accessClientKeyStore = fakeAccessClientKeyStore({
        [controller.controllerId]: 'phone-access-client',
    })
    await render(
        <ControllerProvider
            accessClientKeyStore={accessClientKeyStore}
            connectors={connectors}
            controllerId={controller.controllerId}
        >
            <CaptureReprobe />
            <HomeControlProvider>{view}</HomeControlProvider>
        </ControllerProvider>
    )
}

function home(options?: {
    lanReachable?: boolean
    relayReachable?: boolean
    relayCovered?: boolean
}) {
    return new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: ['phone-access-client'],
        devices: [LAMP, PLUG],
        rooms: [
            { id: 'bedroom', name: 'Bedroom', sortOrder: 2 },
            { id: 'living', name: 'Living Room', sortOrder: 1 },
        ],
        ...options,
    })
}

async function emitCapabilities(
    controller: FakeController,
    capabilities: CapabilityCurrentState[]
) {
    await act(async () => {
        controller.emit({
            type: 'capabilitySnapshot',
            epoch: 'epoch-1',
            revision: 1,
            capabilities,
        } as never)
    })
}

describe('browsing Rooms and Devices', () => {
    it('lists Devices in their Rooms, ordered like the Home', async () => {
        await renderSurface(home())
        await screen.findByText('Reading Lamp')
        await screen.findByText('Living Room')

        const headers = screen
            .getAllByRole('header')
            .map((header) => header.props.children)
        expect(headers).toEqual(['Living Room', 'Bedroom', 'No Room'])
        expect(screen.getByText('No Devices in this Room.')).toBeTruthy()
        expect(screen.getByText('Desk Plug')).toBeTruthy()
    })

    it('shows every Device on the Devices tab', async () => {
        await renderSurface(home(), <DevicesView />)
        await screen.findByText('Reading Lamp')
        expect(screen.getByText('Desk Plug')).toBeTruthy()
        expect(screen.queryByRole('header')).toBeNull()
    })

    it('shows reported state, and a Device that is offline', async () => {
        await renderSurface(home())
        const lamp = await screen.findByLabelText('Reading Lamp')
        expect(within(lamp).getByText('On · 50%')).toBeTruthy()
        expect(lamp.props.accessibilityValue).toEqual({ text: 'On · 50%' })
        expect(within(lamp).queryByText('Brightness')).toBeNull()
        expect(
            within(screen.getByLabelText('Desk Plug')).getByText('Offline')
        ).toBeTruthy()
    })

    it('shows battery, and says when it is low', async () => {
        const controller = home()
        controller.devices = [
            { ...LAMP, state: { contact: true, battery: 91 } },
            { ...PLUG, online: true, state: { battery: 9, battery_low: true } },
        ]
        await renderSurface(controller)
        const lamp = await screen.findByLabelText('Reading Lamp')
        expect(within(lamp).getByText('Closed')).toBeTruthy()
        expect(within(lamp).getByText('91%')).toBeTruthy()
        expect(
            within(screen.getByLabelText('Desk Plug')).getByText(
                'Low battery · 9%'
            )
        ).toBeTruthy()
    })

    it('offers to add a Device when the Home has none', async () => {
        const controller = home()
        controller.devices = []
        await renderSurface(controller)
        await screen.findByText('No Devices yet')
        expect(screen.getByRole('button', { name: 'Add Device' })).toBeTruthy()
    })

    it('updates when the Device reports new state', async () => {
        jest.useFakeTimers()
        try {
            const controller = home()
            await renderSurface(controller)
            await screen.findByText('On · 50%')

            controller.setDevices([
                { ...LAMP, state: { state: 'ON', brightness: 254 } },
                PLUG,
            ])
            await act(async () => {
                await jest.advanceTimersByTimeAsync(5_000)
            })
            await screen.findByText('On · 100%')
        } finally {
            jest.useRealTimers()
        }
    })

    it('marks one unavailable Capability without hiding the others', async () => {
        const controller = home()
        await renderSurface(controller)
        await screen.findByText('Reading Lamp')

        await emitCapabilities(controller, [
            capability({ capabilityId: 'lamp-power' }),
            capability({
                capabilityId: 'lamp-voltage',
                kind: 'voltage',
                value: undefined,
                availability: {
                    status: 'unavailable',
                    reason: 'freshnessExpired',
                    since: '2026-11-01T00:00:00Z',
                },
            } as never),
        ])

        const lamp = screen.getByLabelText('Reading Lamp')
        expect(within(lamp).getByText('12.5 W')).toBeTruthy()
        expect(within(lamp).getByText('Unknown')).toBeTruthy()
        expect(within(lamp).getByText('On · 50%')).toBeTruthy()
    })

    it('shows the power of a strip once, in its status', async () => {
        const controller = home()
        controller.devices = [
            {
                ...LAMP,
                type: 'strip',
                state: {
                    outlets: [
                        { id: '1', name: 'Kettle', state: 'ON' },
                        { id: '2', name: 'Fan', state: 'OFF' },
                    ],
                },
            },
        ]
        await renderSurface(controller)
        await screen.findByText('1 of 2 on')
        await emitCapabilities(controller, [
            capability({ capabilityId: 'strip-power' }),
            capability({
                capabilityId: 'kettle-power',
                physicalScope: { kind: 'component', componentId: '1' },
            } as never),
        ])
        await screen.findByText('1 of 2 on · 13 W')
        expect(screen.queryByText('Power draw')).toBeNull()
        expect(screen.getByText('Power draw (Kettle)')).toBeTruthy()
    })
})

describe('reads that fail while connected', () => {
    it('says in one notice that the Devices and the Rooms both failed', async () => {
        jest.useFakeTimers()
        try {
            const controller = home()
            controller.roomsAvailable = false
            await renderSurface(controller)
            await screen.findByText('Couldn’t load the Rooms')
            expect(
                screen.getByText('Devices are shown without their Rooms.')
            ).toBeTruthy()

            controller.devicesAvailable = false
            await act(async () => {
                await jest.advanceTimersByTimeAsync(5_000)
            })

            await screen.findByText('Couldn’t refresh the Devices')
            expect(
                screen.getByText(
                    /Couldn’t load the Rooms either\. Devices are shown without their Rooms\./
                )
            ).toBeTruthy()
            expect(
                screen.getAllByRole('button', { name: 'Try again' })
            ).toHaveLength(1)
        } finally {
            jest.useRealTimers()
        }
    })

    it('says so when neither the Devices nor the Rooms load', async () => {
        const controller = home()
        controller.roomsAvailable = false
        controller.devicesAvailable = false
        await renderSurface(controller)

        await screen.findByText('Couldn’t load the Devices')
        await screen.findByText(/Couldn’t load the Rooms either\./)
        expect(
            screen.getAllByRole('button', { name: 'Try again' })
        ).toHaveLength(1)
    })
})

describe('connection status', () => {
    it('says when it is on the Home network', async () => {
        await renderSurface(home())
        await screen.findByText('Home network')
    })

    it('says when it fell back to Relay', async () => {
        await renderSurface(home({ lanReachable: false }))
        await screen.findByText('Relay')
        await screen.findByText('Reading Lamp')
    })

    it('picks up Device state over Relay, which pushes none', async () => {
        const controller = home({ lanReachable: false })
        controller.devices = [{ ...LAMP, state: undefined }]
        await renderSurface(controller)
        expect(await screen.findByText('Reading Lamp')).toBeTruthy()
        expect(
            screen.queryByRole('switch', { name: /Reading Lamp/ })
        ).toBeNull()

        controller.devices = [{ ...LAMP, state: { state: 'ON' } }]
        await waitFor(
            () =>
                expect(
                    screen.getByRole('switch', { name: /Reading Lamp/ })
                ).toBeTruthy(),
            { timeout: 8_000 }
        )
    }, 12_000)

    it('lists Devices in their Rooms over Relay', async () => {
        await renderSurface(home({ lanReachable: false }))
        await screen.findByText('Relay')
        await screen.findByText('Living Room')
        expect(screen.getByText('Bedroom')).toBeTruthy()
        expect(screen.queryByText('Couldn’t load the Rooms')).toBeNull()
    })

    it('does not call Devices unassigned when the Controller returns no Rooms', async () => {
        const controller = home({ lanReachable: false })
        controller.roomsAvailable = false
        await renderSurface(controller)
        await screen.findByText('Reading Lamp')
        await screen.findByText('Couldn’t load the Rooms')
        expect(screen.queryByText('No Room')).toBeNull()
    })

    it('says when it is still connecting', async () => {
        const controller = home()
        const connectors = fakeControllerConnectors(controller)
        let finishDiscovery = () => {}
        const discovering = new Promise<void>((resolve) => {
            finishDiscovery = resolve
        })
        await renderSurface(controller, <RoomsView />, {
            ...connectors,
            createLocalLinkTransport: (options) => {
                const link = connectors.createLocalLinkTransport(options)
                if (!link) return null
                const connect = link.connect.bind(link)
                link.connect = async () => {
                    await discovering
                    await connect()
                }
                return link
            },
        })
        await screen.findByText('Connecting…')

        await act(async () => finishDiscovery())
        await screen.findByText('Home network')
    })

    it('says when neither path works, with nothing to show', async () => {
        await renderSurface(
            home({ lanReachable: false, relayReachable: false })
        )
        await screen.findByText('Can’t reach the Controller')
        expect(
            screen.getByText('Your Devices appear here once it can be reached.')
        ).toBeTruthy()
        expect(screen.queryByText(/out of date/)).toBeNull()
    })

    it('says remote access needs a Plan without selling one', async () => {
        await renderSurface(home({ lanReachable: false, relayCovered: false }))
        await screen.findByText('Remote access needs a Cloud Plan')
        expect(
            screen.getByText(
                'This Home still works on the Home network. Your Devices appear here once it can be reached.'
            )
        ).toBeTruthy()
        expect(screen.getByText('Try again')).toBeTruthy()
        expect(screen.queryByRole('link')).toBeNull()
        expect(screen.queryByText(/See Plans|subscribe|\$|nemu\./)).toBeNull()
        expect(screen.queryByText('Can’t reach the Controller')).toBeNull()
    })
})

describe('offline with state already seen', () => {
    async function goOffline(controller: FakeController) {
        controller.goOffline()
        await act(() => reprobe())
        await screen.findByText('Can’t reach the Controller')
    }

    it('keeps Devices but marks them stale', async () => {
        const controller = home()
        await renderSurface(controller)
        await screen.findByText('Reading Lamp')

        await goOffline(controller)

        expect(
            screen.getByText(
                'What you see may be out of date, and controls are off. Nothing is saved to send later.'
            )
        ).toBeTruthy()
        const lamp = screen.getByLabelText('Reading Lamp')
        expect(within(lamp).getByText('Last known · On · 50%')).toBeTruthy()
    })

    it('keeps Capability readings, labelled as last known', async () => {
        const controller = home()
        await renderSurface(controller)
        await screen.findByText('Reading Lamp')
        await emitCapabilities(controller, [
            capability({ capabilityId: 'lamp-power' }),
        ])
        await screen.findByText('12.5 W')

        await goOffline(controller)

        await screen.findByText('12.5 W (last known)')
    })

    it('becomes current again when the Controller returns', async () => {
        const controller = home()
        await renderSurface(controller)
        await screen.findByText('Reading Lamp')
        await goOffline(controller)

        controller.lanReachable = true
        await act(() => reprobe())

        await screen.findByText('Home network')
        await waitFor(() =>
            expect(screen.queryByText(/^Last known/)).toBeNull()
        )
    })
})
