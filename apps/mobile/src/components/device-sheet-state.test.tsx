import { ControllerProvider } from '@nemu/controller'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import type { Device, DeviceState, DeviceType } from '@nemu/protocol'
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from '@testing-library/react-native'

import { DevicesView } from '~/components/control-surface'
import { DeviceSheet } from '~/components/device-sheet'
import { HomeControlProvider } from '~/components/home-control'

jest.mock('expo-router', () => ({
    useRouter: () => ({ push: jest.fn() }),
    useSegments: () => [],
}))

const NOT_REPORTED = /hasn’t reported its state/
const NOTHING_TO_SHOW = /reports nothing this app can show/

describe.each([
    ['LAN', true],
    ['Relay', false],
] as const)('Device state in the sheet over %s', (_label, lanReachable) => {
    function home(type: DeviceType, state: DeviceState | undefined) {
        const device: Device = {
            id: 'device',
            name: 'Thing',
            type,
            protocol: 'zigbee',
            externalId: '0x1',
            roomId: null,
            online: true,
            state,
        }
        return new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: ['phone-access-client'],
            devices: [device],
            lanReachable,
        })
    }

    async function show(
        controller: FakeController,
        content = <DeviceSheet deviceId="device" onClose={() => {}} />
    ) {
        const accessClientKeyStore = fakeAccessClientKeyStore({
            lake: 'phone-access-client',
        })
        await render(
            <ControllerProvider
                accessClientKeyStore={accessClientKeyStore}
                connectors={fakeControllerConnectors(controller)}
                controllerId="lake"
            >
                <HomeControlProvider>{content}</HomeControlProvider>
            </ControllerProvider>
        )
    }

    it.each<[DeviceType, DeviceState, string[]]>([
        [
            'sensor',
            { temperature: 21.4, humidity: 48, battery: 91, linkquality: 100 },
            ['Temperature', '21.4 °C', '48%', '91%'],
        ],
        ['contact', { contact: false }, ['Contact', 'Open']],
        ['occupancy', { occupancy: true }, ['Motion', 'Detected']],
        [
            'lock',
            { state: 'LOCK', lock_state: 'not_fully_locked' },
            ['Lock', 'Not fully locked'],
        ],
        ['cover', { state: 'OPEN', position: 60 }, ['Open', '60%']],
    ])('shows what a %s reports', async (type, state, texts) => {
        await show(home(type, state))
        await screen.findByRole('button', { name: 'Rename' })
        for (const text of texts) {
            expect(screen.getAllByText(text).length).toBeGreaterThan(0)
        }
        expect(screen.queryByText(/100/)).toBeNull()
        expect(screen.queryByText(NOT_REPORTED)).toBeNull()
        expect(screen.queryByText(NOTHING_TO_SHOW)).toBeNull()
    })

    it('labels what an offline Device last reported', async () => {
        const controller = home('sensor', { temperature: 21.4 })
        controller.devices = controller.devices.map((device) => ({
            ...device,
            online: false,
        }))
        await show(controller)
        await screen.findByText('21.4 °C (last known)')
        expect(screen.getByText('Offline')).toBeTruthy()
        expect(screen.getByText('This Device is offline')).toBeTruthy()
        expect(screen.getByText('You see its last known values.')).toBeTruthy()
    })

    it('says what it does not know about a Device', async () => {
        await show(home('sensor', { temperature: 21.4 }))
        await screen.findByText('Details')
        expect(screen.getByText('Model')).toBeTruthy()
        expect(screen.getByText('Manufacturer')).toBeTruthy()
        expect(screen.getAllByText('Unknown')).toHaveLength(2)
    })

    it('offers to load the Rooms again when they did not load', async () => {
        const controller = home('sensor', { temperature: 21.4 })
        controller.rooms = [{ id: 'den', name: 'Den', sortOrder: 1 }]
        controller.roomsAvailable = false
        await show(controller)
        await screen.findByText('Couldn’t load the Rooms')
        expect(
            screen.getByText('The Room can’t be changed until they load.')
        ).toBeTruthy()

        controller.roomsAvailable = true
        await act(async () => {
            fireEvent.press(screen.getByRole('button', { name: 'Try again' }))
        })
        expect(await screen.findByLabelText('Den')).toBeTruthy()
        expect(screen.queryByText('Couldn’t load the Rooms')).toBeNull()
    })

    it('controls each gang of a switch by its own endpoint', async () => {
        const controller = home('switch', {
            state_left: 'ON',
            state_right: 'OFF',
        })
        await show(controller)
        const right = await screen.findByLabelText('Thing Right')
        expect(screen.getByLabelText('Thing Left').props.value).toBe(true)
        expect(screen.getByText('1 of 2 on')).toBeTruthy()

        await act(async () => {
            fireEvent(right, 'valueChange', true)
        })

        await waitFor(() =>
            expect(controller.commands[0]?.command.payload).toEqual({
                state_right: 'ON',
            })
        )
    })

    it.each([
        ['has not reported', undefined, NOT_REPORTED],
        ['reported an empty state', {}, NOT_REPORTED],
        ['reports only unknown fields', { linkquality: 9 }, NOTHING_TO_SHOW],
    ])('says so when the Device %s', async (_case, state, message) => {
        await show(home('switch', state))
        expect(await screen.findByText(message)).toBeTruthy()
    })

    it('shows the error instead of loading forever, and recovers', async () => {
        const controller = home('switch', { state: 'ON' })
        controller.devicesAvailable = false
        await show(controller)

        await screen.findByText('Couldn’t load the Devices')
        expect(screen.getByText(/Relay command timed out/)).toBeTruthy()

        controller.devicesAvailable = true
        await act(async () => {
            fireEvent.press(screen.getByRole('button', { name: 'Try again' }))
        })
        await screen.findByLabelText('Thing Power')
        expect(screen.queryByText('Couldn’t load the Devices')).toBeNull()
    })

    it('keeps the last values and says a refresh failed', async () => {
        jest.useFakeTimers()
        try {
            const controller = home('switch', { state: 'ON' })
            await show(
                controller,
                <>
                    <DeviceSheet deviceId="device" onClose={() => {}} />
                    <DevicesView />
                </>
            )
            await screen.findByRole('button', { name: 'Rename' })
            controller.devicesAvailable = false
            await act(async () => {
                await jest.advanceTimersByTimeAsync(5_000)
            })

            expect(
                screen.getAllByText('Couldn’t refresh the Devices')
            ).toHaveLength(2)
            expect(screen.getAllByLabelText('Thing Power')).toHaveLength(2)
            expect(screen.getAllByText('Last known · On')).toHaveLength(2)
            expect(screen.queryByText('On')).toBeNull()
            for (const power of screen.getAllByLabelText('Thing Power')) {
                expect(power.props.disabled).toBe(true)
            }
        } finally {
            jest.useRealTimers()
        }
    })
})
