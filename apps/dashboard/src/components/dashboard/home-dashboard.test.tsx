import { FakeController } from '@nemu/controller/testing'
import type { Device } from '@nemu/protocol'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { HomeDashboard } from './home-dashboard'

const lamp = (index: number, roomId: string | null): Device => ({
    id: `lamp-${index}`,
    name: `Lamp ${index}`,
    type: 'light',
    protocol: 'matter',
    externalId: String(index),
    roomId,
    online: true,
    state: { state: 'ON' },
})

function home(devices: Device[], lanReachable = true) {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        devices,
        rooms: [
            { id: 'den', name: 'Den', sortOrder: 0 },
            { id: 'attic', name: 'Attic', sortOrder: 1 },
        ],
        lanReachable,
    })
    renderWithController(<HomeDashboard />, controller)
    return controller
}

afterEach(() => {
    vi.useRealTimers()
})

it('counts every Device in a Room, including the ones it leaves out', async () => {
    home([
        ...Array.from({ length: 8 }, (_, index) => lamp(index, 'den')),
        lamp(9, null),
    ])
    const den = await screen.findByRole('heading', { name: 'Den' })
    expect(
        within(den.parentElement as HTMLElement).getByText('6 of 8')
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'No Room' })).toBeInTheDocument()
})

it('keeps the last values and turns controls off when the Controller is lost', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const controller = home([lamp(1, 'den')])
    await screen.findByRole('heading', { name: 'Den' })
    controller.goOffline()
    await act(() => vi.advanceTimersByTimeAsync(5_000))

    expect(
        await screen.findByText('Can’t reach the Controller')
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Den' })).toBeInTheDocument()
    expect(screen.getByText('Last known · On')).toBeInTheDocument()
    expect(screen.getByText('1 / 1')).toHaveClass('text-muted-foreground')
    expect(screen.getByText('1', { selector: '.text-2xl' })).toHaveClass(
        'text-muted-foreground'
    )
    expect(screen.getByText('Offline')).not.toHaveClass('text-muted-foreground')
    expect(screen.getByRole('switch', { name: 'Lamp 1 Power' })).toBeDisabled()
})

it('says so and turns controls off when a refresh fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const controller = home([lamp(1, 'den')])
    await screen.findByRole('heading', { name: 'Den' })
    controller.devicesAvailable = false
    await act(() => vi.advanceTimersByTimeAsync(5_000))

    expect(screen.getByRole('alert')).toHaveTextContent(
        'Couldn’t refresh the Devices'
    )
    expect(screen.getByRole('switch', { name: 'Lamp 1 Power' })).toBeDisabled()
})

it.each([
    ['the Home network', true],
    ['Relay', false],
])('shows a Room without Devices over %s', async (_name, lanReachable) => {
    home([lamp(1, 'den')], lanReachable)
    const attic = await screen.findByRole('heading', { name: 'Attic' })
    expect(
        within(attic.closest('.space-y-3') as HTMLElement).getByText(
            'No Devices in this Room.'
        )
    ).toBeInTheDocument()
})

it('shows the Rooms of a Home without Devices', async () => {
    home([])
    expect(await screen.findByText('No Devices yet')).toBeInTheDocument()
    expect(
        await screen.findByRole('heading', { name: 'Attic' })
    ).toBeInTheDocument()
})

it('shows Devices without their Rooms until the Rooms load', async () => {
    const controller = home([lamp(1, 'den')])
    controller.roomsAvailable = false
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn’t load the Rooms'
    )
    expect(screen.getByRole('heading', { name: 'Devices' })).toBeInTheDocument()

    controller.roomsAvailable = true
    await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    })
    expect(
        await screen.findByRole('heading', { name: 'Den' })
    ).toBeInTheDocument()
})

it('says what remote access needs, and that the Home still works at home', async () => {
    renderWithController(
        <HomeDashboard />,
        new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
            lanReachable: false,
            relayCovered: false,
        })
    )
    expect(
        await screen.findByText('Remote access needs a Cloud Plan')
    ).toBeInTheDocument()
    expect(
        screen.getByText(
            'This Home still works on the Home network. Devices appear here once it can be reached.'
        )
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'See Plans' })).toHaveAttribute(
        'href',
        '/plan'
    )
    expect(screen.queryByText('Can’t reach the Controller')).toBeNull()
})
