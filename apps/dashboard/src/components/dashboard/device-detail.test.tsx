import { CONFIRMATION_WINDOW_MS, ControllerConnection } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import type { Device } from '@nemu/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { DeviceDetail } from './device-detail'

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
    vi.restoreAllMocks()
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
    expect(
        screen.getByText('Accepted. Waiting for the Device to report on…')
    ).toBeInTheDocument()

    await act(() => vi.advanceTimersByTimeAsync(CONFIRMATION_WINDOW_MS))
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    const notice = screen
        .getByText('Not confirmed: on')
        .closest('[data-slot="notice"]')
    expect(notice).toHaveAttribute('role', 'status')
})

const LIGHT: Device = {
    ...LAMP,
    state: {
        state: 'ON',
        brightness: 127,
        color_temp: 400,
        color: { hex: '#FF0000' },
    },
}

const STRIP: Device = {
    ...LAMP,
    type: 'strip',
    state: {
        outlets: [
            { id: '1', name: 'Kettle', state: 'OFF' },
            { id: '2', name: 'Toaster', state: 'OFF' },
        ],
    },
}

function detail(device: Device, options: { lanReachable?: boolean } = {}) {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        devices: [device],
        rooms: [{ id: 'den', name: 'Den', sortOrder: 0 }],
        ...options,
    })
    renderWithController(<DeviceDetail deviceId="lamp" />, controller)
    return controller
}

it('turns controls off and says why while the Device is offline', async () => {
    const controller = detail({ ...LIGHT, online: false })
    expect(
        await screen.findByRole('switch', { name: 'Lamp Power' })
    ).toBeDisabled()
    for (const slider of screen.getAllByRole('slider')) {
        expect(slider).toHaveAttribute('data-disabled')
    }
    expect(screen.getByText('This Device is offline')).toBeInTheDocument()
    expect(controller.commands).toHaveLength(0)
})

it.each([
    ['Brightness', 0, { brightness: 130 }, 'Sending 51%…', '50'],
    ['Color temperature', 1, { color_temp: 392 }, 'Sending 2551 K…', '2500'],
] as const)('sends %s once, on release, and keeps the reported value', async (_name, index, payload, sending, value) => {
    const controller = detail(LIGHT)
    vi.spyOn(ControllerConnection.prototype, 'sendCommand').mockImplementation(
        async (command) => {
            controller.commands.push({ command, via: 'lan' })
            return await new Promise(() => {})
        }
    )
    await screen.findByRole('switch', { name: 'Lamp Power' })
    const slider = () => screen.getAllByRole('slider')[index] as HTMLElement
    await waitFor(() => expect(slider()).not.toHaveAttribute('data-disabled'))
    fireEvent.keyDown(slider(), { key: 'ArrowRight' })
    expect(controller.commands).toHaveLength(0)
    fireEvent.keyUp(slider(), { key: 'ArrowRight' })

    expect(controller.commands.map(({ command }) => command.payload)).toEqual([
        payload,
    ])
    expect(screen.getByText(sending)).toBeInTheDocument()
    expect(slider()).toHaveAttribute('aria-valuenow', value)
    expect(slider()).toHaveAttribute('data-disabled')
})

it('sends a color once the picker closes', async () => {
    const controller = detail(LIGHT)
    const color = await screen.findByLabelText('Lamp color')
    await waitFor(() => expect(color).toBeEnabled())
    fireEvent.input(color, { target: { value: '#00ff00' } })
    expect(screen.getByText('#00FF00')).toBeInTheDocument()
    expect(controller.commands).toHaveLength(0)

    await act(async () => {
        color.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(controller.commands.map(({ command }) => command.payload)).toEqual([
        { color: { hex: '#00FF00' } },
    ])
})

it('tracks each outlet on its own', async () => {
    const controller = detail(STRIP)
    controller.commandResult = () => ({
        requestId: 'cmd-1',
        ok: true,
        outcome: 'accepted',
    })
    const kettle = await screen.findByRole('switch', { name: 'Lamp Kettle' })
    await waitFor(() => expect(kettle).toBeEnabled())
    await act(async () => {
        fireEvent.click(kettle)
    })
    expect(kettle).toBeDisabled()
    expect(screen.getByRole('switch', { name: 'Lamp Toaster' })).toBeEnabled()
})

it('controls each endpoint of a switch on its own', async () => {
    const controller = detail({
        ...LAMP,
        type: 'switch',
        state: { state_left: 'ON', state_l1: 'OFF' },
    })
    expect(await screen.findByText('1 of 2 on')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Lamp Left' })).toBeChecked()
    const second = screen.getByRole('switch', { name: 'Lamp L1' })
    await waitFor(() => expect(second).toBeEnabled())
    await act(async () => {
        fireEvent.click(second)
    })
    expect(controller.commands.map(({ command }) => command.payload)).toEqual([
        { state_l1: 'ON' },
    ])
})

it('stops waiting for brightness once the light is turned off', async () => {
    const controller = detail(LIGHT)
    controller.commandResult = () => ({
        requestId: 'cmd-1',
        ok: true,
        outcome: 'accepted',
    })
    const toggle = await screen.findByRole('switch', { name: 'Lamp Power' })
    const slider = () => screen.getAllByRole('slider')[0] as HTMLElement
    await waitFor(() => expect(slider()).not.toHaveAttribute('data-disabled'))
    fireEvent.keyDown(slider(), { key: 'PageUp' })
    await act(async () => {
        fireEvent.keyUp(slider(), { key: 'PageUp' })
    })
    expect(
        screen.getByText('Accepted. Waiting for the Device to report 60%…')
    ).toBeInTheDocument()
    await act(async () => {
        fireEvent.click(toggle)
    })
    expect(
        screen.getByText('Accepted. Waiting for the Device to report off…')
    ).toBeInTheDocument()
    expect(screen.queryByText(/report 60%/)).not.toBeInTheDocument()
})

it('shows readings with their units, and not what has a control', async () => {
    detail({
        ...LIGHT,
        state: { ...LIGHT.state, battery: 0, linkquality: 90 },
    })
    expect(await screen.findByText('Readings')).toBeInTheDocument()
    expect(screen.getByText('Battery')).toBeInTheDocument()
    expect(screen.getByText(/^0%/)).toBeInTheDocument()
    expect(screen.queryByText('127')).not.toBeInTheDocument()
    expect(screen.queryByText('Linkquality')).not.toBeInTheDocument()
    expect(screen.getAllByText('Brightness')).toHaveLength(1)
})

it('puts the status over the readings of a Device without controls', async () => {
    detail({
        ...LAMP,
        type: 'contact',
        state: { contact: true, temperature: 21.4 },
    })
    await waitFor(() => expect(screen.getByText('21.4 °C')).toBeInTheDocument())
    expect(screen.getAllByText('Closed')).toHaveLength(2)
    expect(screen.queryByText('Controls')).not.toBeInTheDocument()
})

it('says what it does not know about a Device', async () => {
    detail({ ...LAMP, state: undefined })
    expect(
        await screen.findByText(/hasn’t reported its state/)
    ).toBeInTheDocument()
    for (const label of ['Model', 'Manufacturer']) {
        expect(screen.getByText(label).parentElement).toHaveTextContent(
            `${label}Unknown`
        )
    }
    expect(screen.queryByText(/Unknown model/)).not.toBeInTheDocument()
})

it('removes the Device only after asking', async () => {
    const controller = detail(LAMP)
    const user = userEvent.setup()
    await user.click(
        await screen.findByRole('button', { name: 'Remove Device' })
    )
    const dialog = await screen.findByRole('alertdialog', {
        name: 'Remove Lamp from this Home?',
    })
    expect(dialog).toHaveTextContent('It will need to be set up again')
    expect(controller.removedDevices).toHaveLength(0)

    await user.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(controller.removedDevices).toHaveLength(1))
})

it('says No Room for a Device without one', async () => {
    detail(LAMP)
    expect(
        await screen.findByRole('button', { name: 'No Room' })
    ).toBeInTheDocument()
})

it('moves, renames and removes the Device over Relay', async () => {
    const controller = detail(
        { ...LAMP, roomId: 'den' },
        { lanReachable: false }
    )
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Den' }))
    await user.click(
        await screen.findByRole('menuitemradio', { name: 'No Room' })
    )
    await waitFor(() => expect(controller.devices[0]?.roomId).toBeNull())

    await user.click(await screen.findByRole('button', { name: 'Rename' }))
    const name = await screen.findByLabelText('Device name')
    await user.clear(name)
    await user.type(name, 'Desk')
    await user.click(screen.getByRole('button', { name: 'Save name' }))
    expect(
        await screen.findByRole('heading', { name: 'Desk' })
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Remove Device' }))
    await user.click(await screen.findByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(controller.removedDevices).toHaveLength(1))
    expect(
        new Set(
            controller.setupRequests.map(({ type, via }) => `${type} ${via}`)
        )
    ).toEqual(
        new Set([
            'assignRoom relay',
            'renameDevice relay',
            'removeDevice relay',
        ])
    )
})

it('renames an outlet over Relay', async () => {
    const controller = detail({ ...STRIP }, { lanReachable: false })
    const user = userEvent.setup()
    await user.click(
        await screen.findByRole('button', { name: 'Rename Kettle' })
    )
    const name = screen.getByLabelText('Outlet name')
    await user.clear(name)
    await user.type(name, 'Lamp{Enter}')
    expect(
        await screen.findByRole('button', { name: 'Rename Lamp' })
    ).toBeInTheDocument()
    expect(controller.setupRequests).toEqual([
        { type: 'patchOutlet', via: 'relay' },
    ])
})

it('offers no outlet rename for a strip the Controller can’t rename', async () => {
    detail({ ...STRIP, protocol: 'zigbee' })
    expect(
        await screen.findByRole('switch', { name: 'Lamp Kettle' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Rename Kettle' })).toBeNull()
})

it('says the Room is unknown and why it can’t change when the Rooms fail', async () => {
    const controller = detail({ ...LAMP, roomId: 'den' })
    controller.roomsAvailable = false
    expect(
        await screen.findByRole('button', { name: 'Unknown' })
    ).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent(
        'The Room can’t be changed until they load.'
    )
    controller.roomsAvailable = true
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: 'Den' })).toBeEnabled()
})

it('keeps the last known Room and turns editing off when the Controller is lost', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const controller = detail({ ...LAMP, roomId: 'den' })
    await screen.findByRole('button', { name: 'Den' })
    controller.goOffline()
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    expect(
        await screen.findByText('Can’t reach the Controller')
    ).toBeInTheDocument()
    for (const name of ['Den', 'Rename', 'Remove Device']) {
        expect(screen.getByRole('button', { name })).toBeDisabled()
    }
})
