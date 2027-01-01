import { FakeController } from '@nemu/controller/testing'
import type { Device } from '@nemu/protocol'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { DeviceDetail } from './device-detail'
import { CONFIRMATION_WINDOW_MS } from './use-command-confirmation'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

const LAMP: Device = {
    id: 'lamp',
    name: 'Lamp',
    type: 'light',
    protocol: 'matter',
    externalId: '7',
    roomId: null,
    online: true,
    state: { state: 'OFF' },
}

afterEach(() => {
    vi.useRealTimers()
})

it.each([
    ['state', { state: { state: 'OFF', linkquality: 90 } }],
    ['online', { online: false }],
])('keeps a Command waiting through an unrelated %s report', async (_name, change) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        devices: [LAMP],
    })
    controller.commandResult = () => ({
        requestId: 'cmd-1',
        ok: true,
        outcome: 'accepted',
    })
    renderWithController(<DeviceDetail deviceId="lamp" />, controller)
    const toggle = (await screen.findAllByRole('switch'))[0] as HTMLElement
    await act(async () => {
        fireEvent.click(toggle)
    })
    expect(controller.commands).toHaveLength(1)

    controller.devices = [{ ...LAMP, ...change }]
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    expect(toggle).toHaveAttribute('aria-checked', 'true')

    await act(() => vi.advanceTimersByTimeAsync(CONFIRMATION_WINDOW_MS))
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    const notice = screen
        .getByText('The Device did not report the change.')
        .closest('[data-slot="notice"]')
    expect(notice).toHaveTextContent('Change not confirmed')
    expect(notice).toHaveAttribute('role', 'status')
})

function detail(device: Device, lanReachable = true) {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        devices: [device],
        rooms: [{ id: 'den', name: 'Den', sortOrder: 0 }],
        lanReachable,
    })
    renderWithController(<DeviceDetail deviceId="lamp" />, controller)
    return controller
}

it('turns controls off while the Device is offline', async () => {
    const controller = detail({
        ...LAMP,
        online: false,
        state: { state: 'ON', brightness: 127 },
    })
    expect(
        await screen.findByRole('switch', { name: 'Lamp power' })
    ).toBeDisabled()
    expect(screen.getByRole('slider')).toHaveAttribute('data-disabled')
    expect(controller.commands).toHaveLength(0)
})

it('removes the Device only after asking', async () => {
    const controller = detail(LAMP)
    const user = userEvent.setup()
    await user.click(
        await screen.findByRole('button', { name: 'Remove Device' })
    )
    expect(
        await screen.findByRole('alertdialog', {
            name: 'Remove Lamp from this Home?',
        })
    ).toHaveTextContent('It will need to be set up again')
    expect(controller.removedDevices).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'Remove Lamp' }))
    await waitFor(() => expect(controller.removedDevices).toHaveLength(1))
})

it('says No Room for a Device without one', async () => {
    detail(LAMP)
    expect(
        await screen.findByRole('button', { name: 'No Room' })
    ).toBeInTheDocument()
})

it('does not show a Room ID as its name over Relay', async () => {
    detail({ ...LAMP, roomId: 'den' }, false)
    expect(
        await screen.findByRole('button', { name: 'Unknown' })
    ).toBeInTheDocument()
    expect(screen.queryByText('den')).not.toBeInTheDocument()
})
