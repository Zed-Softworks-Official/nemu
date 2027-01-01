import {
    CONFIRMATION_WINDOW_MS,
    ControllerConnection,
    UNCONFIRMED_MESSAGE,
} from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import type { CommandResult, Device, DeviceState } from '@nemu/protocol'
import { act, fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { DeviceCard } from './device-card'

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

async function toggled() {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
    })
    controller.commandResult = () => ({
        requestId: 'cmd-1',
        ok: true,
        outcome: 'accepted',
    })
    let report: (state: DeviceState, online?: boolean) => void = () => {}
    function ReportingCard() {
        const [device, setDevice] = useState(LAMP)
        report = (state, online = true) =>
            act(() => setDevice({ ...LAMP, state, online }))
        return <DeviceCard device={device} />
    }
    renderWithController(<ReportingCard />, controller)
    const toggle = screen.getByRole('switch', { name: 'Lamp Power' })
    await vi.waitFor(() => expect(toggle).not.toHaveAttribute('data-disabled'))
    await act(async () => {
        fireEvent.click(toggle)
    })
    expect(controller.commands).toHaveLength(1)
    return { controller, toggle, report }
}

afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
})

const WAITING = 'Accepted. Waiting for the Device to report on…'

describe('A Command from a Device card', () => {
    it('says it is sending until the Controller answers', async () => {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        })
        let answer: (result: CommandResult) => void = () => {}
        vi.spyOn(
            ControllerConnection.prototype,
            'sendCommand'
        ).mockReturnValueOnce(
            new Promise((resolve) => {
                answer = resolve
            })
        )
        renderWithController(<DeviceCard device={LAMP} />, controller)
        const toggle = screen.getByRole('switch', { name: 'Lamp Power' })
        await vi.waitFor(() => expect(toggle).toBeEnabled())
        fireEvent.click(toggle)

        expect(screen.getByRole('status')).toHaveTextContent('Sending on…')
        expect(toggle).toHaveAttribute('aria-checked', 'false')
        expect(toggle).toBeDisabled()

        await act(async () => answer({ requestId: 'cmd-1', ok: true }))
        expect(screen.getByRole('status')).toHaveTextContent(WAITING)
    })

    it('shows the reported value and sends nothing else while it waits', async () => {
        const { controller, toggle } = await toggled()
        expect(toggle).toHaveAttribute('aria-checked', 'false')
        expect(toggle).toBeDisabled()
        expect(screen.getByRole('status')).toHaveTextContent(WAITING)
        fireEvent.click(toggle)
        expect(controller.commands).toHaveLength(1)
    })

    it('is a warning when the Device never confirms it, and can be tried again', async () => {
        const { controller, toggle } = await toggled()
        await act(() => vi.advanceTimersByTimeAsync(CONFIRMATION_WINDOW_MS))
        const notice = screen.getByRole('status')
        expect(notice).toHaveTextContent('Not confirmed: on')
        expect(notice).toHaveTextContent(UNCONFIRMED_MESSAGE)
        expect(notice.querySelector('.text-warning')).toBeInTheDocument()
        expect(toggle).toBeEnabled()

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
        })
        expect(controller.commands).toHaveLength(2)
        expect(screen.getByRole('status')).toHaveTextContent(WAITING)
    })

    it('is a failure when its adapter reports one, until dismissed', async () => {
        const { controller, toggle } = await toggled()
        await act(async () =>
            controller.emit({
                type: 'commandResult',
                requestId: 'cmd-1',
                ok: false,
                outcome: 'failed',
                error: { code: 'failed', message: 'command failed: failed' },
            })
        )
        expect(screen.getByRole('alert')).toHaveTextContent('Failed: on')
        expect(toggle).toHaveAttribute('aria-checked', 'false')
        fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('keeps waiting through reports that do not confirm it', async () => {
        const { report } = await toggled()
        report({ state: 'OFF', linkquality: 90 })
        report({ state: 'OFF', linkquality: 90 }, false)
        expect(screen.getByRole('status')).toHaveTextContent(WAITING)

        await act(() => vi.advanceTimersByTimeAsync(CONFIRMATION_WINDOW_MS))
        expect(screen.getByRole('status')).toHaveTextContent(
            'Not confirmed: on'
        )
        report({ state: 'ON' })
        expect(screen.getByRole('status')).toHaveTextContent('Confirmed: on')
    })

    it('is confirmed by a report of the requested value', async () => {
        const { toggle, report } = await toggled()
        report({ state: 'ON' })
        expect(toggle).toHaveAttribute('aria-checked', 'true')
        expect(screen.getByRole('status')).toHaveTextContent('Confirmed: on')
        await act(() => vi.advanceTimersByTimeAsync(CONFIRMATION_WINDOW_MS))
        expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })
})

describe('A Device card', () => {
    function card(change: Partial<Device>, refreshFailed = false) {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        })
        const device = { ...LAMP, ...change }
        const view = renderWithController(
            <>
                <DeviceCard device={device} refreshFailed={refreshFailed} />
                <DeviceCard device={{ ...LAMP, name: 'Live Lamp' }} />
            </>,
            controller
        )
        return {
            ...view,
            connected: () =>
                vi.waitFor(() =>
                    expect(
                        screen.getByRole('switch', { name: 'Live Lamp Power' })
                    ).toBeEnabled()
                ),
        }
    }

    it('shows an empty battery', () => {
        card({ state: { state: 'OFF', battery: 0 } })
        expect(screen.getByText('Low battery · 0%')).toBeInTheDocument()
    })

    it('wraps its status instead of cutting the value behind the battery', () => {
        card({ state: { state: 'ON', brightness: 127, battery: 0 } }, true)
        const status = screen.getByText('Last known · On · 50%')
        expect(status).not.toHaveClass('truncate')
        expect(status.parentElement).toHaveClass('flex-wrap')
        expect(status.parentElement).toHaveTextContent('Low battery · 0%')
    })

    it('warns about a low battery that reports no level', () => {
        card({ state: { state: 'OFF', battery_low: true } })
        expect(screen.getByText('Low battery')).toBeInTheDocument()
    })

    it('turns its switch off while the Device is offline', async () => {
        const { connected, container } = card({
            online: false,
            state: { state: 'ON' },
        })
        await connected()
        expect(screen.getByText('Offline')).toBeInTheDocument()
        expect(
            screen.getByRole('switch', { name: 'Lamp Power' })
        ).toBeDisabled()
        expect(container.querySelector('[data-lit=true]')).toBeNull()
    })

    it('shows the last known value, unlit, after a failed refresh', async () => {
        const { connected, container } = card({ state: { state: 'ON' } }, true)
        await connected()
        expect(screen.getByText('Last known · On')).toBeInTheDocument()
        expect(
            screen.getByRole('switch', { name: 'Lamp Power' })
        ).toBeDisabled()
        expect(container.querySelector('[data-lit=true]')).toBeNull()
    })
})
