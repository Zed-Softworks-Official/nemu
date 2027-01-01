import { FakeController } from '@nemu/controller/testing'
import type { Device } from '@nemu/protocol'
import { act, screen, within } from '@testing-library/react'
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

function home(devices: Device[]) {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        devices,
        rooms: [{ id: 'den', name: 'Den', sortOrder: 0 }],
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
    expect(screen.getByRole('switch', { name: 'Toggle Lamp 1' })).toBeDisabled()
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
    expect(screen.getByRole('switch', { name: 'Toggle Lamp 1' })).toBeDisabled()
})
