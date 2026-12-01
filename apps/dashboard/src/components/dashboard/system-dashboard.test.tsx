import { FakeController } from '@nemu/controller/testing'
import type { SystemStatus } from '@nemu/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { SYSTEM_STATUS_POLL_MS, SystemDashboard } from './system-dashboard'

const gib = 1024 ** 3

function home(options?: { lanReachable?: boolean }) {
    return new FakeController({
        controllerId: 'lake',
        name: 'Lake House',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        lanReachable: options?.lanReachable ?? true,
    })
}

function reading(label: string): HTMLElement {
    const term = screen.getByText(label, { selector: 'dt' })
    const container = term.closest('[data-level]')
    if (!(container instanceof HTMLElement)) {
        throw new Error(`No reading labelled ${label}`)
    }
    return container
}

function ClosablePage() {
    const [open, setOpen] = useState(true)
    return (
        <>
            <button onClick={() => setOpen(false)} type="button">
                Close page
            </button>
            {open ? <SystemDashboard /> : null}
        </>
    )
}

describe('System page', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    for (const lanReachable of [true, false]) {
        it(`colours each reading by the level the Controller returns over ${lanReachable ? 'LAN' : 'Relay'}`, async () => {
            const controller = home({ lanReachable })
            const host: SystemStatus['host'] = {
                cpu: { value: 12.5, unit: 'percent', level: 'ok' },
                cpuTemperature: {
                    value: 81,
                    unit: 'celsius',
                    level: 'critical',
                },
                memoryUsed: {
                    value: 7 * gib,
                    unit: 'bytes',
                    level: 'warning',
                },
                memoryTotal: { value: 8 * gib, unit: 'bytes', level: 'ok' },
            }
            controller.systemStatus.host = host
            controller.systemStatus.storage.diskUsed = {
                value: null,
                unit: 'bytes',
                level: 'unavailable',
            }
            renderWithController(<SystemDashboard />, controller)

            expect(await screen.findByText('12.5%')).toBeInTheDocument()
            expect(reading('CPU')).toHaveAttribute('data-level', 'ok')

            const temperature = reading('CPU temperature')
            expect(temperature).toHaveAttribute('data-level', 'critical')
            expect(within(temperature).getByText('81 °C')).toBeInTheDocument()
            expect(
                within(temperature).getByText('Critical')
            ).toBeInTheDocument()

            const memory = reading('Memory')
            expect(memory).toHaveAttribute('data-level', 'warning')
            expect(
                within(memory).getByText('7.0 GB of 8.0 GB')
            ).toBeInTheDocument()
            expect(within(memory).getByText('Warning')).toBeInTheDocument()

            const disk = reading('Disk used')
            expect(disk).toHaveAttribute('data-level', 'unavailable')
            expect(within(disk).getByText('Unavailable')).toBeInTheDocument()
        })
    }

    it('shows a missing sensor as unavailable, never as 0', async () => {
        const controller = home()
        controller.systemStatus.host.cpuTemperature = {
            value: null,
            unit: 'celsius',
            level: 'unavailable',
        }
        renderWithController(<SystemDashboard />, controller)

        await screen.findByText('12.5%')
        const temperature = reading('CPU temperature')
        expect(temperature).toHaveAttribute('data-level', 'unavailable')
        expect(within(temperature).getByText('Unavailable')).toBeInTheDocument()
        expect(within(temperature).queryByText(/0/)).not.toBeInTheDocument()
    })

    it('lists every service the Controller reports with how long it has been in that state', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(new Date('2026-11-30T14:05:00Z'))
        const controller = home()
        controller.systemStatus.services = [
            {
                service: 'zigbee',
                status: 'down',
                level: 'critical',
                since: '2026-11-30T14:00:00Z',
            },
            {
                service: 'convexLink',
                status: 'degraded',
                level: 'warning',
                since: '2026-11-30T12:00:00Z',
            },
            {
                service: 'solarInverter',
                status: 'up',
                level: 'ok',
                since: '2026-11-28T11:00:00Z',
            },
        ]
        renderWithController(<SystemDashboard />, controller)

        const services = within(
            await screen.findByRole('list', { name: 'Services' })
        )
        const rows = services.getAllByRole('listitem')
        expect(rows.map((row) => row.textContent)).toEqual([
            'Zigbeefor 5 minDown',
            'Convex linkfor 2 h 5 minDegraded',
            'Solar inverterfor 2 d 3 hUp',
        ])
        expect(rows.map((row) => row.getAttribute('data-level'))).toEqual([
            'critical',
            'warning',
            'ok',
        ])
    })

    it('keeps the last-known readings greyed out while the Controller is unreachable', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
        const controller = home()
        controller.clientNetwork.relay = false
        renderWithController(<SystemDashboard />, controller)
        await screen.findByText('12.5%')
        expect(
            screen.getByRole('region', { name: 'System readings' })
        ).toHaveAttribute('data-stale', 'false')

        controller.goOffline()
        await act(async () => {
            vi.advanceTimersByTime(SYSTEM_STATUS_POLL_MS)
        })
        const title = await screen.findByText('Controller unreachable')
        const banner = title.closest('[role="alert"]')
        if (!(banner instanceof HTMLElement)) throw new Error('No banner')
        expect(
            within(banner).getByText('Home network: reachable from this device')
        ).toBeInTheDocument()
        expect(
            within(banner).getByText('Relay: not reachable from this device')
        ).toBeInTheDocument()

        await act(async () => {
            vi.advanceTimersByTime(3 * 60_000)
        })
        expect(
            within(banner).getByText(
                'These readings are not live: last updated 3 min ago.'
            )
        ).toBeInTheDocument()
        const readings = screen.getByRole('region', { name: 'System readings' })
        expect(readings).toHaveAttribute('data-stale', 'true')
        expect(within(readings).getByText('12.5%')).toBeInTheDocument()
    })

    it("shows Home-network reach as unknown when this device can't tell", async () => {
        const controller = home()
        controller.lanReachable = false
        controller.relayReachable = false
        controller.clientNetwork.homeNetworkSignal = false
        renderWithController(<SystemDashboard />, controller)
        const title = await screen.findByText('Controller unreachable')
        const banner = title.closest('[role="alert"]')
        if (!(banner instanceof HTMLElement)) throw new Error('No banner')
        expect(
            within(banner).getByText('Home network: unknown from this device')
        ).toBeInTheDocument()
        expect(
            within(banner).getByText('Relay: reachable from this device')
        ).toBeInTheDocument()
    })

    it('reads the System status every 5 seconds while open and stops when closed', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
        const controller = home()
        renderWithController(<ClosablePage />, controller)
        await screen.findByText('12.5%')
        expect(controller.systemStatusRequests).toHaveLength(1)

        controller.systemStatus.host.cpu = {
            value: 93,
            unit: 'percent',
            level: 'warning',
        }
        await act(async () => {
            vi.advanceTimersByTime(SYSTEM_STATUS_POLL_MS - 1)
        })
        expect(controller.systemStatusRequests).toHaveLength(1)
        await act(async () => {
            vi.advanceTimersByTime(1)
        })
        expect(await screen.findByText('93%')).toBeInTheDocument()
        expect(controller.systemStatusRequests).toHaveLength(2)

        fireEvent.click(screen.getByRole('button', { name: 'Close page' }))
        expect(screen.queryByText('93%')).not.toBeInTheDocument()
        await act(async () => {
            vi.advanceTimersByTime(4 * SYSTEM_STATUS_POLL_MS)
        })
        expect(controller.systemStatusRequests).toHaveLength(2)
    })

    it('retries a failed read on request', async () => {
        const controller = home()
        controller.membershipActive = false
        renderWithController(<SystemDashboard />, controller)
        expect(
            await screen.findByText('System status could not be refreshed')
        ).toBeInTheDocument()

        controller.membershipActive = true
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        expect(await screen.findByText('12.5%')).toBeInTheDocument()
        await waitFor(() =>
            expect(
                screen.queryByText('System status could not be refreshed')
            ).not.toBeInTheDocument()
        )
    })
})
