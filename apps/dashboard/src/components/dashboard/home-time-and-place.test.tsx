import { useControllerFeature } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Reconnect } from '~/test/reconnect'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { HomeTimeAndPlace } from './home-time-and-place'

function home(options: {
    lanReachable: boolean
    role?: 'owner' | 'member'
    features?: string[]
}) {
    return new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        role: 'owner',
        ...options,
    })
}

function browserIn(timezone: string) {
    const real = Intl.DateTimeFormat.prototype.resolvedOptions
    vi.spyOn(
        Intl.DateTimeFormat.prototype,
        'resolvedOptions'
    ).mockImplementation(function (this: Intl.DateTimeFormat) {
        return { ...real.call(this), timeZone: timezone }
    })
}

function FeaturesRead() {
    return useControllerFeature('automations') === null ? null : (
        <p>Features read</p>
    )
}

async function openDialog(name: 'Change timezone' | 'Change location') {
    const trigger = await screen.findByRole('button', { name })
    await waitFor(() => expect(trigger).toBeEnabled())
    fireEvent.click(trigger)
    return within(await screen.findByRole('dialog', { name }))
}

async function dialogClosed() {
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
}

afterEach(() => {
    vi.restoreAllMocks()
})

describe('Home time and place that can’t be read', () => {
    it('offers Try again, and shows the values once the read works', async () => {
        const controller = home({ lanReachable: true })
        controller.automations.timezone = 'Europe/London'
        const read = vi
            .spyOn(controller.automations, 'homeTimezone')
            .mockImplementation(() => {
                throw new Error('The Controller didn’t answer.')
            })
        renderWithController(<HomeTimeAndPlace />, controller)

        expect(await screen.findByRole('alert')).toHaveTextContent(
            /Couldn’t load the Home time and place/
        )
        expect(screen.queryByText('Home timezone')).toBeNull()

        read.mockRestore()
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

        expect(await screen.findByText('Europe/London')).toBeVisible()
        expect(screen.queryByRole('alert')).toBeNull()
    })
})

describe('Home time and place while the Controller can’t be reached', () => {
    it('keeps an Owner’s values, with changing them off until it is back', async () => {
        const controller = home({ lanReachable: true })
        controller.automations.timezone = 'Europe/London'
        controller.automations.location = { latitude: 51.51, longitude: -0.13 }
        renderWithController(
            <>
                <Reconnect />
                <HomeTimeAndPlace />
            </>,
            controller
        )
        await screen.findByText('Europe/London')

        controller.goOffline()
        fireEvent.click(screen.getByText(/^Reconnect/))
        await screen.findByText('Reconnect via offline')

        expect(screen.getByText('Europe/London')).toHaveClass(
            'text-muted-foreground'
        )
        expect(screen.getByText('51.51, -0.13')).toBeVisible()
        for (const name of [
            'Change timezone',
            'Change location',
            'Clear location',
        ]) {
            expect(screen.getByRole('button', { name })).toBeDisabled()
        }

        controller.lanReachable = true
        fireEvent.click(screen.getByText(/^Reconnect/))
        await waitFor(() =>
            expect(
                screen.getByRole('button', { name: 'Change location' })
            ).toBeEnabled()
        )
    })

    it('keeps what an Owner typed in an open dialog, with saving off until it is back', async () => {
        const controller = home({ lanReachable: true })
        controller.automations.location = { latitude: 51.51, longitude: -0.13 }
        renderWithController(
            <>
                <Reconnect />
                <HomeTimeAndPlace />
            </>,
            controller
        )
        const dialog = await openDialog('Change location')
        fireEvent.change(dialog.getByLabelText('Latitude'), {
            target: { value: '52' },
        })

        controller.goOffline()
        fireEvent.click(screen.getByText(/^Reconnect/))
        await screen.findByText('Reconnect via offline')
        const save = dialog.getByRole('button', { name: 'Save location' })
        expect(save).toBeDisabled()

        controller.lanReachable = true
        fireEvent.click(screen.getByText(/^Reconnect/))
        await waitFor(() => expect(save).toBeEnabled())
        expect(dialog.getByLabelText('Latitude')).toHaveValue('52')
    })
})

describe.each([
    ['a Local link', true],
    ['the Relay', false],
])('Home timezone and location over %s (NEM-415)', (_path, lanReachable) => {
    it("pre-fills an Owner's first timezone from the browser and saves it", async () => {
        browserIn('Europe/Lisbon')
        const controller = home({ lanReachable })
        renderWithController(<HomeTimeAndPlace />, controller)

        expect(await screen.findByText('Timezone not set')).toBeVisible()
        const dialog = await openDialog('Change timezone')
        expect(dialog.getByLabelText('Home timezone')).toHaveValue(
            'Europe/Lisbon'
        )
        expect(controller.automations.timezone).toBeNull()

        fireEvent.click(dialog.getByRole('button', { name: 'Save timezone' }))
        await waitFor(() =>
            expect(controller.automations.timezone).toBe('Europe/Lisbon')
        )
        await dialogClosed()
        expect(await screen.findByText('Europe/Lisbon')).toBeVisible()
    })

    it("pre-fills the current name for a browser's old timezone name (NEM-441)", async () => {
        browserIn('Asia/Calcutta')
        const controller = home({ lanReachable })
        renderWithController(<HomeTimeAndPlace />, controller)

        const dialog = await openDialog('Change timezone')
        expect(dialog.getByLabelText('Home timezone')).toHaveValue(
            'Asia/Kolkata'
        )

        fireEvent.click(dialog.getByRole('button', { name: 'Save timezone' }))
        await waitFor(() =>
            expect(controller.automations.timezone).toBe('Asia/Kolkata')
        )
    })

    it('lets an Owner search the timezone list and pick one', async () => {
        const controller = home({ lanReachable })
        controller.automations.timezone = 'Europe/London'
        renderWithController(<HomeTimeAndPlace />, controller)
        const dialog = await openDialog('Change timezone')
        const timezone = dialog.getByLabelText('Home timezone')
        expect(timezone).toHaveValue('Europe/London')

        fireEvent.change(timezone, { target: { value: 'new york' } })
        const save = dialog.getByRole('button', { name: 'Save timezone' })
        expect(save).toBeDisabled()
        fireEvent.click(
            screen.getByRole('button', { name: 'America/New_York' })
        )

        expect(timezone).toHaveValue('America/New_York')
        expect(
            screen.queryByRole('list', { name: 'Matching timezones' })
        ).toBeNull()
        fireEvent.click(save)
        await waitFor(() =>
            expect(controller.automations.nextTimezone?.timezone).toBe(
                'America/New_York'
            )
        )
    })

    it('finds a timezone by its old name and saves the current one (NEM-439)', async () => {
        const controller = home({ lanReachable })
        renderWithController(<HomeTimeAndPlace />, controller)

        const dialog = await openDialog('Change timezone')
        fireEvent.change(dialog.getByLabelText('Home timezone'), {
            target: { value: 'Calcutta' },
        })
        fireEvent.click(screen.getByRole('button', { name: 'Asia/Kolkata' }))
        fireEvent.click(screen.getByRole('button', { name: 'Save timezone' }))

        await waitFor(() =>
            expect(controller.automations.timezone).toBe('Asia/Kolkata')
        )
    })

    it('only saves a timezone from the list', async () => {
        const controller = home({ lanReachable })
        renderWithController(<HomeTimeAndPlace />, controller)

        const dialog = await openDialog('Change timezone')
        fireEvent.change(dialog.getByLabelText('Home timezone'), {
            target: { value: 'Mars/Olympus_Mons' },
        })

        expect(
            screen.getByRole('button', { name: 'Save timezone' })
        ).toBeDisabled()
        expect(screen.getByText('Pick a timezone from the list.')).toBeTruthy()
    })

    it('shows when a timezone change takes effect', async () => {
        const controller = home({ lanReachable })
        controller.automations.timezone = 'Europe/London'
        controller.automations.nextLocalMidnight = () =>
            '2026-12-05T00:00:00.000Z'
        renderWithController(<HomeTimeAndPlace />, controller)

        const dialog = await openDialog('Change timezone')
        fireEvent.change(dialog.getByLabelText('Home timezone'), {
            target: { value: 'Asia/Tokyo' },
        })
        fireEvent.click(dialog.getByRole('button', { name: 'Save timezone' }))
        await dialogClosed()

        expect(
            await screen.findByText(/Changes to Asia\/Tokyo at midnight/)
        ).toBeTruthy()
        expect(controller.automations.timezone).toBe('Europe/London')
        expect(controller.automations.nextTimezone?.timezone).toBe('Asia/Tokyo')
    })

    it('lets an Owner set the Home location rounded, then clear it', async () => {
        const controller = home({ lanReachable })
        renderWithController(<HomeTimeAndPlace />, controller)

        expect(await screen.findByText('Location not set')).toBeVisible()
        expect(
            screen.getByRole('button', { name: 'Clear location' })
        ).toBeDisabled()
        const location = await openDialog('Change location')
        fireEvent.change(location.getByLabelText('Latitude'), {
            target: { value: '51.507351' },
        })
        fireEvent.change(location.getByLabelText('Longitude'), {
            target: { value: '-0.127758' },
        })
        fireEvent.click(screen.getByRole('button', { name: 'Save location' }))

        await waitFor(() =>
            expect(controller.automations.location).toEqual({
                latitude: 51.51,
                longitude: -0.13,
            })
        )
        await dialogClosed()
        expect(screen.getByText('51.51, -0.13')).toBeVisible()

        fireEvent.click(screen.getByRole('button', { name: 'Clear location' }))
        const dialog = await screen.findByRole('alertdialog', {
            name: 'Clear the Home location?',
        })
        expect(controller.automations.location).not.toBeNull()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Clear' }))
        await waitFor(() => expect(controller.automations.location).toBeNull())
        expect(await screen.findByText('Location not set')).toBeVisible()
    })

    it('says why a location wasn’t saved, and keeps what was typed', async () => {
        const controller = home({ lanReachable })
        renderWithController(<HomeTimeAndPlace />, controller)
        const dialog = await openDialog('Change location')
        fireEvent.change(dialog.getByLabelText('Latitude'), {
            target: { value: '51.5' },
        })
        fireEvent.click(dialog.getByRole('button', { name: 'Save location' }))

        expect(await dialog.findByRole('alert')).toHaveTextContent(
            'Couldn’t save the locationEnter both a latitude and a longitude.'
        )
        expect(dialog.getByLabelText('Latitude')).toHaveValue('51.5')
        expect(controller.automations.location).toBeNull()

        fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
        await dialogClosed()
        const again = await openDialog('Change location')
        expect(again.getByLabelText('Latitude')).toHaveValue('')
        expect(again.queryByRole('alert')).toBeNull()
    })

    it('fills the location from the browser, rounded', async () => {
        const getCurrentPosition = vi.fn((success: PositionCallback) =>
            success({
                coords: { latitude: 48.858_37, longitude: 2.294_481 },
            } as GeolocationPosition)
        )
        vi.stubGlobal('navigator', {
            ...navigator,
            geolocation: { getCurrentPosition },
        })
        const controller = home({ lanReachable })
        renderWithController(<HomeTimeAndPlace />, controller)

        const dialog = await openDialog('Change location')
        fireEvent.click(
            dialog.getByRole('button', {
                name: 'Use this browser’s location',
            })
        )

        await waitFor(() =>
            expect(dialog.getByLabelText('Latitude')).toHaveValue('48.86')
        )
        expect(dialog.getByLabelText('Longitude')).toHaveValue('2.29')
        expect(controller.automations.location).toBeNull()
        vi.unstubAllGlobals()
    })

    it('waits for the browser’s location before it can be saved', async () => {
        const answers: PositionCallback[] = []
        vi.stubGlobal('navigator', {
            ...navigator,
            geolocation: {
                getCurrentPosition: (success: PositionCallback) =>
                    answers.push(success),
            },
        })
        const controller = home({ lanReachable })
        controller.automations.location = { latitude: 51.51, longitude: -0.13 }
        renderWithController(<HomeTimeAndPlace />, controller)
        const find = { name: 'Use this browser’s location' }
        const save = { name: 'Save location' }

        const closed = await openDialog('Change location')
        fireEvent.click(closed.getByRole('button', find))
        expect(closed.getByRole('button', save)).toBeDisabled()
        fireEvent.click(closed.getByRole('button', { name: 'Cancel' }))
        await dialogClosed()

        const dialog = await openDialog('Change location')
        expect(dialog.getByRole('button', save)).toBeEnabled()
        fireEvent.click(dialog.getByRole('button', find))
        const answer = (latitude: number, longitude: number) =>
            ({ coords: { latitude, longitude } }) as GeolocationPosition
        await act(async () => answers[0]?.(answer(1, 1)))
        expect(dialog.getByRole('button', save)).toBeDisabled()
        expect(dialog.getByLabelText('Latitude')).toHaveValue('51.51')

        await act(async () => answers[1]?.(answer(48.858_37, 2.294_481)))
        expect(dialog.getByLabelText('Latitude')).toHaveValue('48.86')
        fireEvent.click(dialog.getByRole('button', save))
        await dialogClosed()
        expect(controller.automations.location).toEqual({
            latitude: 48.86,
            longitude: 2.29,
        })
        vi.unstubAllGlobals()
    })

    it('shows a Member both settings without a way to change them', async () => {
        browserIn('Europe/Lisbon')
        const controller = home({ lanReachable, role: 'member' })
        controller.automations.timezone = 'Europe/London'
        controller.automations.location = { latitude: 51.51, longitude: -0.13 }
        renderWithController(<HomeTimeAndPlace />, controller)

        expect(await screen.findByText('Europe/London')).toBeTruthy()
        expect(await screen.findByText('51.51, -0.13')).toBeTruthy()
        expect(screen.getByText('Only Owners can change these.')).toBeTruthy()
        expect(screen.queryByRole('button', { name: /Change/ })).toBeNull()
        expect(screen.queryByRole('button', { name: /Clear/ })).toBeNull()
    })

    it('shows a Member that neither is set, without the browser timezone', async () => {
        browserIn('Europe/Lisbon')
        renderWithController(
            <HomeTimeAndPlace />,
            home({ lanReachable, role: 'member' })
        )

        expect(await screen.findByText('Timezone not set')).toBeTruthy()
        expect(screen.getByText('Location not set')).toBeTruthy()
        expect(screen.queryByText('Europe/Lisbon')).toBeNull()
    })

    it("shows a Member another Owner's changes as Core announces them", async () => {
        const controller = home({ lanReachable, role: 'member' })
        renderWithController(<HomeTimeAndPlace />, controller)
        expect(await screen.findByText('Timezone not set')).toBeTruthy()

        act(() => {
            controller.automations.timezone = 'Asia/Tokyo'
            controller.emit({ type: 'homeTimezoneChanged' })
        })
        expect(await screen.findByText('Asia/Tokyo')).toBeTruthy()

        act(() => {
            controller.automations.location = {
                latitude: 35.68,
                longitude: 139.69,
            }
            controller.emit({ type: 'homeLocationChanged' })
        })
        expect(await screen.findByText('35.68, 139.69')).toBeTruthy()

        act(() => {
            controller.automations.location = null
            controller.emit({ type: 'homeLocationChanged' })
        })
        expect(await screen.findByText('Location not set')).toBeTruthy()
    })

    it('reads both again when Core says it missed pushes (NEM-440)', async () => {
        const controller = home({ lanReachable, role: 'member' })
        controller.automations.timezone = 'Europe/London'
        renderWithController(<HomeTimeAndPlace />, controller)
        expect(await screen.findByText('Europe/London')).toBeTruthy()

        act(() => {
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
        const controller = home({ lanReachable, role: 'member' })
        controller.automations.timezone = 'Europe/London'
        renderWithController(
            <>
                <Reconnect />
                <HomeTimeAndPlace />
            </>,
            controller
        )
        expect(await screen.findByText('Europe/London')).toBeTruthy()

        controller.goOffline()
        fireEvent.click(screen.getByRole('button', { name: /^Reconnect/ }))
        await screen.findByRole('button', { name: 'Reconnect via offline' })
        expect(screen.getByText('Europe/London')).toHaveClass(
            'text-muted-foreground'
        )

        controller.automations.timezone = 'Asia/Tokyo'
        controller.automations.location = { latitude: 35.68, longitude: 139.69 }
        controller.lanReachable = lanReachable
        controller.relayReachable = true
        fireEvent.click(screen.getByRole('button', { name: /^Reconnect/ }))

        expect(await screen.findByText('Asia/Tokyo')).toBeTruthy()
        expect(await screen.findByText('35.68, 139.69')).toBeTruthy()
    })

    it('reads both again when the link reopens on the same path (NEM-438)', async () => {
        const controller = home({ lanReachable, role: 'member' })
        controller.automations.timezone = 'Europe/London'
        renderWithController(
            <>
                <Reconnect />
                <HomeTimeAndPlace />
            </>,
            controller
        )
        expect(await screen.findByText('Europe/London')).toBeTruthy()
        const requests = controller.automations.requests.length

        controller.automations.timezone = 'Asia/Tokyo'
        fireEvent.click(screen.getByRole('button', { name: /^Reconnect/ }))

        expect(await screen.findByText('Asia/Tokyo')).toBeTruthy()
        expect(controller.automations.requests.length).toBeGreaterThan(requests)
    })

    it("shows an Owner another Owner's changes, and starts the next edit from them", async () => {
        const controller = home({ lanReachable })
        controller.automations.timezone = 'Europe/London'
        renderWithController(<HomeTimeAndPlace />, controller)
        await screen.findByText('Europe/London')

        act(() => {
            controller.automations.timezone = 'Asia/Tokyo'
            controller.automations.location = {
                latitude: 35.68,
                longitude: 139.69,
            }
            controller.emit({ type: 'homeTimezoneChanged' })
            controller.emit({ type: 'homeLocationChanged' })
        })

        expect(await screen.findByText('Asia/Tokyo')).toBeVisible()
        expect(await screen.findByText('35.68, 139.69')).toBeVisible()
        const dialog = await openDialog('Change location')
        expect(dialog.getByLabelText('Latitude')).toHaveValue('35.68')
    })

    it('shares one session read with every other screen asking (NEM-430)', async () => {
        const controller = home({ lanReachable })
        renderWithController(
            <>
                <FeaturesRead />
                <FeaturesRead />
                <HomeTimeAndPlace />
            </>,
            controller
        )

        expect(await screen.findByText('Home timezone')).toBeTruthy()
        expect(screen.getAllByText('Features read')).toHaveLength(2)
        expect(controller.sessionRequests).toEqual([
            lanReachable ? 'lan' : 'relay',
        ])
    })

    it('stays hidden when the Controller does not announce Automations', async () => {
        const controller = home({ lanReachable, features: [] })
        renderWithController(
            <>
                <FeaturesRead />
                <HomeTimeAndPlace />
            </>,
            controller
        )

        expect(await screen.findByText('Features read')).toBeTruthy()
        expect(screen.queryByText('Home time and place')).toBeNull()
        expect(controller.automations.requests).toEqual([])
    })
})
