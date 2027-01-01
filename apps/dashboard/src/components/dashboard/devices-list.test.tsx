import { FakeController } from '@nemu/controller/testing'
import type { Device } from '@nemu/protocol'
import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { DevicesList } from './devices-list'

const LAMP: Device = {
    id: 'lamp',
    name: 'Lamp',
    type: 'light',
    protocol: 'matter',
    externalId: '7',
    roomId: null,
    online: true,
    state: { state: 'ON' },
}

afterEach(() => {
    vi.useRealTimers()
})

function list(devices: Device[]) {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        devices,
    })
    renderWithController(<DevicesList />, controller)
    return controller
}

it('stops calling values live when the Controller is lost', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const controller = list([LAMP])
    expect(await screen.findByText('Live now')).toBeInTheDocument()
    controller.goOffline()
    await act(() => vi.advanceTimersByTimeAsync(5_000))

    expect(
        await screen.findByText('Can’t reach the Controller')
    ).toBeInTheDocument()
    expect(screen.getByText('Last known')).toBeInTheDocument()
    expect(screen.queryByText('Live now')).not.toBeInTheDocument()
})

it('offers to add a Device when the Home has none', async () => {
    list([])
    expect(await screen.findByText('No Devices yet')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Add Device' })).toHaveAttribute(
        'href',
        '/devices/add'
    )
})

it('shows a low battery', async () => {
    list([{ ...LAMP, state: { state: 'ON', battery: 4, battery_low: true } }])
    expect(await screen.findByText('Low battery · 4%')).toBeInTheDocument()
})

it('offers to read the Devices again after the first read failed', async () => {
    const controller = list([LAMP])
    controller.devicesAvailable = false
    expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn’t load the Devices'
    )
    controller.devicesAvailable = true
    await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    })
    expect(await screen.findByText('Lamp')).toBeInTheDocument()
})
