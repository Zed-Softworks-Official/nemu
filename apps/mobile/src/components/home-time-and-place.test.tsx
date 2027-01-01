import { useController, useControllerFeature } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import type { SessionRole } from '@nemu/protocol'
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from '@testing-library/react-native'
import * as Location from 'expo-location'
import { Pressable, Text } from 'react-native'

import { HomeSessionProvider, type MobileHome } from '~/components/home-session'
import { pairedServices } from '~/test/home-session-services'
import { UpdatesHost } from '~/test/updates-host'
import SettingsScreen from '../app/(app)/(tabs)/(home,devices,energy)/settings'

jest.mock('expo-router', () => ({
    useRouter: () => ({ push: () => {} }),
    useIsFocused: () => true,
    useSegments: () => [],
}))

jest.mock('~/components/drawer-menu-button', () => ({
    DrawerMenuButton: () => null,
}))

jest.mock('expo-location', () => ({
    Accuracy: { Low: 2 },
    requestForegroundPermissionsAsync: jest.fn(),
    getCurrentPositionAsync: jest.fn(),
}))

const LAKE: MobileHome = { controllerId: 'lake', name: 'Lake House' }

function phoneIn(timezone: string) {
    const real = Intl.DateTimeFormat.prototype.resolvedOptions
    jest.spyOn(
        Intl.DateTimeFormat.prototype,
        'resolvedOptions'
    ).mockImplementation(function (this: Intl.DateTimeFormat) {
        return { ...real.call(this), timeZone: timezone }
    })
}

async function renderSettings(controller: FakeController) {
    const { services } = await pairedServices(controller)
    await render(
        <HomeSessionProvider homes={[LAKE]} services={services}>
            <FeaturesRead />
            <Reconnect />
            <UpdatesHost>
                <SettingsScreen />
            </UpdatesHost>
        </HomeSessionProvider>
    )
}

afterEach(() => {
    jest.restoreAllMocks()
    jest.clearAllMocks()
})

function Reconnect() {
    const { status, reprobe } = useController()
    return (
        <Pressable accessibilityRole="button" onPress={() => void reprobe()}>
            <Text>Reconnect via {status.mode}</Text>
        </Pressable>
    )
}

function FeaturesRead() {
    return useControllerFeature('automations') === null ? null : (
        <Text>Features read</Text>
    )
}

describe.each([
    ['LAN', true],
    ['Relay', false],
] as const)('Home timezone and location over %s (NEM-415)', (_label, lanReachable) => {
    function lake(
        role: SessionRole,
        options: { features?: string[] } = {}
    ): FakeController {
        return new FakeController({
            controllerId: 'lake',
            name: 'Lake House',
            lanReachable,
            acceptedAccessClients: ['phone'],
            role,
            ...options,
        })
    }

    it("pre-fills an Owner's first timezone from the phone and saves it", async () => {
        phoneIn('Pacific/Auckland')
        const controller = lake('owner')
        await renderSettings(controller)

        const timezone = await screen.findByLabelText('Home timezone')
        expect(timezone.props.value).toBe('Pacific/Auckland')
        expect(controller.automations.timezone).toBeNull()

        await fireEvent.press(
            screen.getByRole('button', { name: 'Save timezone' })
        )
        await waitFor(() =>
            expect(controller.automations.timezone).toBe('Pacific/Auckland')
        )
    })

    it("pre-fills the current name for a phone's old timezone name (NEM-441)", async () => {
        phoneIn('Asia/Calcutta')
        const controller = lake('owner')
        await renderSettings(controller)

        const timezone = await screen.findByLabelText('Home timezone')
        expect(timezone.props.value).toBe('Asia/Kolkata')

        await fireEvent.press(
            screen.getByRole('button', { name: 'Save timezone' })
        )
        await waitFor(() =>
            expect(controller.automations.timezone).toBe('Asia/Kolkata')
        )
    })

    it('lets an Owner search the timezone list and pick one', async () => {
        const controller = lake('owner')
        controller.automations.timezone = 'Europe/London'
        await renderSettings(controller)
        const timezone = await screen.findByLabelText('Home timezone')
        await waitFor(() => expect(timezone.props.value).toBe('Europe/London'))

        await fireEvent.changeText(timezone, 'new york')
        expect(
            screen.getByRole('button', { name: 'Save timezone' })
        ).toBeDisabled()
        await fireEvent.press(
            screen.getByRole('button', { name: 'America/New_York' })
        )

        expect(screen.getByLabelText('Home timezone').props.value).toBe(
            'America/New_York'
        )
        expect(
            screen.queryByRole('button', { name: 'America/New_York' })
        ).toBeNull()
        await fireEvent.press(
            screen.getByRole('button', { name: 'Save timezone' })
        )
        await waitFor(() =>
            expect(controller.automations.nextTimezone?.timezone).toBe(
                'America/New_York'
            )
        )
    })

    it('finds a timezone by its old name and saves the current one (NEM-439)', async () => {
        const controller = lake('owner')
        await renderSettings(controller)

        await fireEvent.changeText(
            await screen.findByLabelText('Home timezone'),
            'Kiev'
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Europe/Kyiv' })
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Save timezone' })
        )

        await waitFor(() =>
            expect(controller.automations.timezone).toBe('Europe/Kyiv')
        )
    })

    it('offers to read the settings again after the first read failed', async () => {
        const controller = lake('member')
        controller.automations.timezone = 'Europe/London'
        const read = jest
            .spyOn(controller.automations, 'homeTimezone')
            .mockImplementation(() => {
                throw new Error('The Controller is starting.')
            })
        await renderSettings(controller)

        expect(
            await screen.findByText('Couldn’t load the Home time and place')
        ).toBeTruthy()
        expect(screen.getByText('The Controller is starting.')).toBeTruthy()

        read.mockRestore()
        for (const again of screen.getAllByRole('button', {
            name: 'Try again',
        })) {
            await fireEvent.press(again)
        }
        expect(await screen.findByText('Europe/London')).toBeTruthy()
    })

    it('only saves a timezone from the list', async () => {
        await renderSettings(lake('owner'))

        await fireEvent.changeText(
            await screen.findByLabelText('Home timezone'),
            'Mars/Olympus_Mons'
        )

        expect(
            screen.getByRole('button', { name: 'Save timezone' })
        ).toBeDisabled()
        expect(screen.getByText('Pick a timezone from the list.')).toBeTruthy()
    })

    it('tells an Owner when a timezone change takes effect', async () => {
        const controller = lake('owner')
        controller.automations.timezone = 'Europe/London'
        controller.automations.nextLocalMidnight = () =>
            '2026-12-05T00:00:00.000Z'
        await renderSettings(controller)

        const timezone = await screen.findByLabelText('Home timezone')
        await waitFor(() => expect(timezone.props.value).toBe('Europe/London'))
        await fireEvent.changeText(timezone, 'Asia/Tokyo')
        await fireEvent.press(
            screen.getByRole('button', { name: 'Save timezone' })
        )

        expect(
            await screen.findByText(/Changes to Asia\/Tokyo at midnight/)
        ).toBeTruthy()
        expect(controller.automations.nextTimezone?.timezone).toBe('Asia/Tokyo')
    })

    it('lets an Owner type coordinates, saved rounded, then clear them', async () => {
        const controller = lake('owner')
        await renderSettings(controller)

        await fireEvent.changeText(
            await screen.findByLabelText('Latitude'),
            '-33.868820'
        )
        await fireEvent.changeText(
            screen.getByLabelText('Longitude'),
            '151.209296'
        )
        await fireEvent.press(
            screen.getByRole('button', { name: 'Save location' })
        )
        await waitFor(() =>
            expect(controller.automations.location).toEqual({
                latitude: -33.87,
                longitude: 151.21,
            })
        )
        expect(screen.getByLabelText('Latitude').props.value).toBe('-33.87')

        await fireEvent.press(
            screen.getByRole('button', { name: 'Clear location' })
        )
        expect(screen.getByText('Clear the Home location?')).toBeTruthy()
        await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }))
        expect(controller.automations.location).not.toBeNull()

        await fireEvent.press(
            screen.getByRole('button', { name: 'Clear location' })
        )
        await fireEvent.press(screen.getByRole('button', { name: 'Clear' }))
        await waitFor(() => expect(controller.automations.location).toBeNull())
        expect(screen.getByLabelText('Latitude').props.value).toBe('')
    })

    it("fills the location from the phone's approximate location, rounded", async () => {
        jest.mocked(
            Location.requestForegroundPermissionsAsync
        ).mockResolvedValue({
            granted: true,
        } as Location.LocationPermissionResponse)
        jest.mocked(Location.getCurrentPositionAsync).mockResolvedValue({
            coords: { latitude: 64.146_582, longitude: -21.942_635 },
        } as Location.LocationObject)
        const controller = lake('owner')
        await renderSettings(controller)

        await fireEvent.press(
            await screen.findByRole('button', {
                name: 'Use this phone’s location',
            })
        )

        await waitFor(() =>
            expect(screen.getByLabelText('Latitude').props.value).toBe('64.15')
        )
        expect(screen.getByLabelText('Longitude').props.value).toBe('-21.94')
        expect(Location.getCurrentPositionAsync).toHaveBeenCalledWith({
            accuracy: Location.Accuracy.Low,
        })
        expect(controller.automations.location).toBeNull()
    })

    it('says so when the phone may not share its location', async () => {
        jest.mocked(
            Location.requestForegroundPermissionsAsync
        ).mockResolvedValue({
            granted: false,
        } as Location.LocationPermissionResponse)
        await renderSettings(lake('owner'))

        await fireEvent.press(
            await screen.findByRole('button', {
                name: 'Use this phone’s location',
            })
        )
        expect(
            await screen.findByText(
                'Allow location access in Settings, or type the coordinates.'
            )
        ).toBeTruthy()
        expect(Location.getCurrentPositionAsync).not.toHaveBeenCalled()
    })

    it('shows a Member both settings without a way to change them', async () => {
        phoneIn('Pacific/Auckland')
        const controller = lake('member')
        controller.automations.timezone = 'Europe/London'
        controller.automations.location = { latitude: 51.51, longitude: -0.13 }
        await renderSettings(controller)

        expect(await screen.findByText('Europe/London')).toBeTruthy()
        expect(await screen.findByText('51.51, -0.13')).toBeTruthy()
        expect(screen.getByText('Only Owners can change these.')).toBeTruthy()
        expect(screen.queryByLabelText('Home timezone')).toBeNull()
        expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull()
        expect(screen.queryByText('Pacific/Auckland')).toBeNull()
    })

    it("shows a Member another Owner's changes as Core announces them", async () => {
        const controller = lake('member')
        await renderSettings(controller)
        expect(await screen.findByText('Timezone not set')).toBeTruthy()

        await act(async () => {
            controller.automations.timezone = 'Asia/Tokyo'
            controller.emit({ type: 'homeTimezoneChanged' })
        })
        expect(await screen.findByText('Asia/Tokyo')).toBeTruthy()

        await act(async () => {
            controller.automations.location = {
                latitude: 35.68,
                longitude: 139.69,
            }
            controller.emit({ type: 'homeLocationChanged' })
        })
        expect(await screen.findByText('35.68, 139.69')).toBeTruthy()

        await act(async () => {
            controller.automations.location = null
            controller.emit({ type: 'homeLocationChanged' })
        })
        expect(await screen.findByText('Location not set')).toBeTruthy()
    })

    it('reads both again when Core says it missed pushes (NEM-440)', async () => {
        const controller = lake('member')
        controller.automations.timezone = 'Europe/London'
        await renderSettings(controller)
        expect(await screen.findByText('Europe/London')).toBeTruthy()

        await act(async () => {
            controller.automations.losePushes(() => {
                controller.automations.timezone = 'Asia/Tokyo'
                controller.automations.location = {
                    latitude: 35.68,
                    longitude: 139.69,
                }
            })
        })

        expect(await screen.findByText('Asia/Tokyo')).toBeTruthy()
        expect(await screen.findByText('35.68, 139.69')).toBeTruthy()
    })

    it('reads both again after the connection comes back, catching changes it missed (NEM-438)', async () => {
        const controller = lake('member')
        controller.automations.timezone = 'Europe/London'
        await renderSettings(controller)
        expect(await screen.findByText('Europe/London')).toBeTruthy()

        controller.goOffline()
        await fireEvent.press(screen.getByRole('button', { name: /Reconnect/ }))
        await screen.findByText('Reconnect via offline')

        controller.automations.timezone = 'Asia/Tokyo'
        controller.automations.location = { latitude: 35.68, longitude: 139.69 }
        controller.lanReachable = lanReachable
        controller.relayReachable = true
        await fireEvent.press(screen.getByRole('button', { name: /Reconnect/ }))

        expect(await screen.findByText('Asia/Tokyo')).toBeTruthy()
        expect(await screen.findByText('35.68, 139.69')).toBeTruthy()
    })

    it('keeps the last settings, marked out of date, when reading them again fails', async () => {
        const controller = lake('member')
        controller.automations.timezone = 'Europe/London'
        await renderSettings(controller)
        expect(await screen.findByText('Europe/London')).toBeTruthy()

        controller.goOffline()
        await fireEvent.press(screen.getByRole('button', { name: /Reconnect/ }))
        await screen.findByText('Reconnect via offline')
        const read = jest
            .spyOn(controller.automations, 'homeTimezone')
            .mockImplementation(() => {
                throw new Error('The Controller is starting.')
            })
        controller.lanReachable = lanReachable
        controller.relayReachable = true
        await fireEvent.press(screen.getByRole('button', { name: /Reconnect/ }))

        await screen.findByText('Couldn’t refresh the Home time and place')
        expect(
            screen.getByText(
                'What you see may be out of date. The Controller is starting.'
            )
        ).toBeTruthy()
        expect(screen.getByText('Europe/London')).toBeTruthy()

        read.mockRestore()
        for (const again of screen.getAllByRole('button', {
            name: 'Try again',
        })) {
            await fireEvent.press(again)
        }
        await waitFor(() =>
            expect(
                screen.queryByText('Couldn’t refresh the Home time and place')
            ).toBeNull()
        )
    })

    it('reads both again when the link reopens on the same path (NEM-438)', async () => {
        const controller = lake('member')
        controller.automations.timezone = 'Europe/London'
        await renderSettings(controller)
        expect(await screen.findByText('Europe/London')).toBeTruthy()

        controller.automations.timezone = 'Asia/Tokyo'
        await fireEvent.press(screen.getByRole('button', { name: /Reconnect/ }))

        expect(await screen.findByText('Asia/Tokyo')).toBeTruthy()
    })

    it("refills an Owner's form with another Owner's changes", async () => {
        const controller = lake('owner')
        controller.automations.timezone = 'Europe/London'
        await renderSettings(controller)
        const timezone = await screen.findByLabelText('Home timezone')
        await waitFor(() => expect(timezone.props.value).toBe('Europe/London'))

        await act(async () => {
            controller.automations.timezone = 'Asia/Tokyo'
            controller.automations.location = {
                latitude: 35.68,
                longitude: 139.69,
            }
            controller.emit({ type: 'homeTimezoneChanged' })
            controller.emit({ type: 'homeLocationChanged' })
        })

        await waitFor(() =>
            expect(screen.getByLabelText('Home timezone').props.value).toBe(
                'Asia/Tokyo'
            )
        )
        await waitFor(() =>
            expect(screen.getByLabelText('Latitude').props.value).toBe('35.68')
        )
    })

    it('shares one session read between the Membership role and every feature check (NEM-430)', async () => {
        const controller = lake('owner')
        await renderSettings(controller)

        expect(await screen.findByLabelText('Home timezone')).toBeTruthy()
        expect(screen.getByText('Features read')).toBeTruthy()
        expect(controller.sessionRequests).toEqual([
            lanReachable ? 'lan' : 'relay',
        ])
    })

    it('is hidden when the Controller does not announce Automations', async () => {
        const controller = lake('owner', { features: [] })
        await renderSettings(controller)

        expect(await screen.findByText('Features read')).toBeTruthy()
        expect(screen.queryByText('Home time and place')).toBeNull()
        expect(controller.automations.requests).toEqual([])
    })
})
