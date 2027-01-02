import { useController, useControllerFeature } from '@nemu/controller'
import { FakeController, FakeTransport } from '@nemu/controller/testing'
import type { SessionRole } from '@nemu/protocol'
import * as Location from 'expo-location'
import { Slot } from 'expo-router'
import {
    act,
    fireEvent,
    renderRouter,
    screen,
    waitFor,
} from 'expo-router/testing-library'
import { Pressable, Text } from 'react-native'

import { HomeSessionProvider, type MobileHome } from '~/components/home-session'
import { pairedServices } from '~/test/home-session-services'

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

const TABS = '../app/(app)/(tabs)/(home,devices,energy)'

async function renderSettings(controller: FakeController) {
    const { services } = await pairedServices(controller)
    return renderRouter(
        {
            _layout: () => (
                <HomeSessionProvider homes={[LAKE]} services={services}>
                    <FeaturesRead />
                    <Reconnect />
                    <Slot />
                </HomeSessionProvider>
            ),
            '(app)/_layout': require('../app/(app)/_layout'),
            '(app)/(tabs)/_layout': require('../app/(app)/(tabs)/_layout'),
            '(app)/(tabs)/(home,devices,energy)/_layout': require(
                `${TABS}/_layout`
            ),
            '(app)/(tabs)/(home)/index': () => null,
            '(app)/(tabs)/(devices)/devices': () => null,
            '(app)/(tabs)/(energy)/energy': () => null,
            '(app)/(tabs)/(home,devices,energy)/settings': require(
                `${TABS}/settings`
            ),
            '(app)/(tabs)/(home,devices,energy)/home-timezone': require(
                `${TABS}/home-timezone`
            ),
            '(app)/(tabs)/(home,devices,energy)/home-location': require(
                `${TABS}/home-location`
            ),
        },
        { initialUrl: '/settings' }
    )
}

async function openTimezone(controller: FakeController) {
    const rendered = await renderSettings(controller)
    await press('Change timezone')
    await screen.findByLabelText('Home timezone')
    return rendered
}

async function openLocation(controller: FakeController) {
    const rendered = await renderSettings(controller)
    await press('Change location')
    await screen.findByLabelText('Latitude')
    return rendered
}

async function press(name: string) {
    await fireEvent.press(await screen.findByRole('button', { name }))
}

const field = (label: string) => screen.getByLabelText(label).props.value

afterEach(() => {
    jest.restoreAllMocks()
    jest.clearAllMocks()
    jest.useRealTimers()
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
        await openTimezone(controller)

        const timezone = screen.getByLabelText('Home timezone')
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
        await openTimezone(controller)

        const timezone = screen.getByLabelText('Home timezone')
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
        await openTimezone(controller)
        const timezone = screen.getByLabelText('Home timezone')
        expect(timezone.props.value).toBe('Europe/London')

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
        await openTimezone(controller)

        await fireEvent.changeText(
            screen.getByLabelText('Home timezone'),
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
        await openTimezone(lake('owner'))

        await fireEvent.changeText(
            screen.getByLabelText('Home timezone'),
            'Mars/Olympus_Mons'
        )

        expect(
            screen.getByRole('button', { name: 'Save timezone' })
        ).toBeDisabled()
        expect(screen.getByText('Pick a timezone from the list.')).toBeTruthy()
    })

    it('closes the timezone sheet once saved, and Settings shows when it takes effect', async () => {
        const controller = lake('owner')
        controller.automations.timezone = 'Europe/London'
        controller.automations.nextLocalMidnight = () =>
            '2026-12-05T00:00:00.000Z'
        const rendered = await openTimezone(controller)
        expect(rendered.getSegments().at(-1)).toBe('home-timezone')

        await fireEvent.changeText(
            screen.getByLabelText('Home timezone'),
            'Asia/Tokyo'
        )
        await press('Save timezone')

        expect(
            await screen.findByText(/Changes to Asia\/Tokyo at midnight/)
        ).toBeTruthy()
        expect(rendered.getSegments().at(-1)).toBe('settings')
        expect(screen.getByText('Europe/London')).toBeTruthy()
        expect(screen.queryByLabelText('Home timezone')).toBeNull()
        expect(controller.automations.nextTimezone?.timezone).toBe('Asia/Tokyo')
    })

    it('keeps the timezone sheet and its choice when the save fails', async () => {
        const controller = lake('owner')
        const rendered = await openTimezone(controller)
        jest.spyOn(controller.automations, 'setTimezone').mockImplementation(
            () => {
                throw new Error('The Controller is starting.')
            }
        )
        await fireEvent.changeText(
            screen.getByLabelText('Home timezone'),
            'Asia/Tokyo'
        )
        await press('Save timezone')

        expect(
            await screen.findByText('Couldn’t save the timezone')
        ).toBeTruthy()
        expect(rendered.getSegments().at(-1)).toBe('home-timezone')
        expect(field('Home timezone')).toBe('Asia/Tokyo')
    })

    it('saves typed coordinates rounded, and Settings shows them', async () => {
        const controller = lake('owner')
        const rendered = await openLocation(controller)

        await fireEvent.changeText(
            screen.getByLabelText('Latitude'),
            '-33.868820'
        )
        await press('Save location')
        expect(
            await screen.findByText('Enter both a latitude and a longitude.')
        ).toBeTruthy()
        expect(rendered.getSegments().at(-1)).toBe('home-location')
        expect(field('Latitude')).toBe('-33.868820')

        await fireEvent.changeText(
            screen.getByLabelText('Longitude'),
            '151.209296'
        )
        await press('Save location')

        expect(await screen.findByText('-33.87, 151.21')).toBeTruthy()
        expect(rendered.getSegments().at(-1)).toBe('settings')
        expect(controller.automations.location).toEqual({
            latitude: -33.87,
            longitude: 151.21,
        })

        await press('Change location')
        await screen.findByLabelText('Latitude')
        expect(field('Latitude')).toBe('-33.87')
    })

    it('says Settings may be out of date when it can’t read a saved change back', async () => {
        const controller = lake('owner')
        controller.automations.timezone = 'Europe/London'
        const rendered = await openTimezone(controller)
        const read = jest
            .spyOn(FakeTransport.prototype, 'getHomeTimezone')
            .mockRejectedValue(new Error('The Controller is starting.'))
        await fireEvent.changeText(
            screen.getByLabelText('Home timezone'),
            'Asia/Tokyo'
        )
        await press('Save timezone')

        expect(
            await screen.findByText('Couldn’t refresh the Home time and place')
        ).toBeTruthy()
        expect(rendered.getSegments().at(-1)).toBe('settings')

        read.mockRestore()
        for (const again of screen.getAllByRole('button', {
            name: 'Try again',
        })) {
            await fireEvent.press(again)
        }
        expect(await screen.findByText(/Asia\/Tokyo/)).toBeTruthy()
        expect(
            screen.queryByText('Couldn’t refresh the Home time and place')
        ).toBeNull()
    })

    it('clears the location in place, after asking', async () => {
        const controller = lake('owner')
        controller.automations.location = { latitude: 51.51, longitude: -0.13 }
        await renderSettings(controller)

        await press('Clear location')
        expect(screen.getByText('Clear the Home location?')).toBeTruthy()
        await press('Cancel')
        expect(controller.automations.location).not.toBeNull()

        await press('Clear location')
        await press('Clear')
        expect(await screen.findByText('Location not set')).toBeTruthy()
        expect(controller.automations.location).toBeNull()
        expect(
            screen.queryByRole('button', { name: 'Clear location' })
        ).toBeNull()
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
        await openLocation(controller)

        await press('Use this phone’s location')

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
        await openLocation(lake('owner'))

        await press('Use this phone’s location')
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
        expect(
            screen.queryByRole('button', { name: /timezone|location/ })
        ).toBeNull()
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

    it("refills an open sheet with another Owner's changes", async () => {
        const controller = lake('owner')
        controller.automations.timezone = 'Europe/London'
        await openTimezone(controller)
        expect(field('Home timezone')).toBe('Europe/London')
        await act(async () => {
            controller.automations.timezone = 'Asia/Tokyo'
            controller.emit({ type: 'homeTimezoneChanged' })
        })
        await waitFor(() => expect(field('Home timezone')).toBe('Asia/Tokyo'))
        await press('Done')

        await press('Change location')
        await screen.findByLabelText('Latitude')
        await act(async () => {
            controller.automations.location = {
                latitude: 35.68,
                longitude: 139.69,
            }
            controller.emit({ type: 'homeLocationChanged' })
        })
        await waitFor(() => expect(field('Latitude')).toBe('35.68'))
    })

    it('shares one session read between the Membership role and every feature check (NEM-430)', async () => {
        const controller = lake('owner')
        await renderSettings(controller)

        expect(await screen.findByText('Home timezone')).toBeTruthy()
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
