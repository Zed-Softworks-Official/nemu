import { useController } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import type { HealthTrendSample, SystemStatus } from '@nemu/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { SYSTEM_STATUS_POLL_MS, SystemDashboard } from './system-dashboard'
import { HEALTH_TREND_POLL_MS } from './system-health-trend'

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

function sample(
    at: string,
    readings?: Partial<Omit<HealthTrendSample, 'at'>>
): HealthTrendSample {
    return {
        at,
        cpuPercent: 20,
        cpuTemperatureCelsius: 50,
        memoryUsedBytes: 4 * gib,
        diskUsedBytes: 100 * gib,
        ...readings,
    }
}

function trendFigure(name: string): HTMLElement {
    return screen.getByRole('figure', { name })
}

function timeline(service: string): string[] {
    return within(screen.getByRole('list', { name: `${service} timeline` }))
        .getAllByRole('listitem')
        .map(
            (segment) =>
                `${segment.getAttribute('data-status')}: ${segment.textContent}`
        )
}

function ReadDevices() {
    const { getDevices } = useController()
    return (
        <button onClick={() => void getDevices().catch(() => {})} type="button">
            Read devices
        </button>
    )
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

    it('shows a synchronized Controller clock', async () => {
        renderWithController(<SystemDashboard />, home())

        await screen.findByText('12.5%')
        const clock = reading('Clock')
        expect(clock).toHaveAttribute('data-level', 'ok')
        expect(within(clock).getByText('Synchronized')).toBeInTheDocument()
        expect(screen.queryByText(/are paused/)).not.toBeInTheDocument()
    })

    it('warns that time-based Automations are paused while the clock is not trustworthy', async () => {
        const controller = home()
        controller.systemStatus.trustworthyTime = false
        renderWithController(<SystemDashboard />, controller)

        await screen.findByText('12.5%')
        const clock = reading('Clock')
        expect(clock).toHaveAttribute('data-level', 'warning')
        expect(within(clock).getByText('Not synchronized')).toBeInTheDocument()
        expect(
            screen.getByText(
                'Time-based Automations are paused until the Controller clock synchronizes.'
            )
        ).toBeInTheDocument()
    })

    it('says when a restore replaced this Controller', async () => {
        const controller = home()
        controller.systemStatus.replaced = true
        renderWithController(<SystemDashboard />, controller)

        expect(
            await screen.findByText(
                'This Controller was replaced: its Home was restored onto another Controller, so it no longer reaches Nemu’s cloud.'
            )
        ).toBeInTheDocument()
    })

    it('leaves the clock out for a Controller that predates Trustworthy time', async () => {
        const controller = home()
        delete controller.systemStatus.trustworthyTime
        renderWithController(<SystemDashboard />, controller)

        await screen.findByText('12.5%')
        expect(
            screen.queryByText('Clock', { selector: 'dt' })
        ).not.toBeInTheDocument()
    })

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

    describe('Log action', () => {
        const everyService: SystemStatus['services'] = [
            'core',
            'postgresql',
            'mqttBroker',
            'valkey',
            'zigbee',
            'matter',
            'updater',
            'logReader',
            'archiver',
            'relayLink',
            'convexLink',
            'wifi',
        ].map((service) => ({
            service,
            status: 'up',
            level: 'ok',
            since: '2026-11-30T14:00:00Z',
        }))

        function logLinks(): Record<string, string | null> {
            return Object.fromEntries(
                screen
                    .getAllByRole('link', { name: /log$/ })
                    .map((link) => [
                        link.getAttribute('aria-label'),
                        link.getAttribute('href'),
                    ])
            )
        }

        it('opens the Service log of each service that runs as a process, for an Owner', async () => {
            const controller = home()
            controller.role = 'owner'
            controller.systemStatus.services = everyService
            renderWithController(<SystemDashboard />, controller)

            await screen.findByRole('list', { name: 'Services' })
            await screen.findByRole('link', { name: 'Open Core log' })
            expect(logLinks()).toEqual({
                'Open Core log': '/system/services/core/log',
                'Open PostgreSQL log': '/system/services/postgresql/log',
                'Open MQTT broker log': '/system/services/mqttBroker/log',
                'Open Valkey log': '/system/services/valkey/log',
                'Open Zigbee log': '/system/services/zigbee/log',
                'Open Matter adapter log': '/system/services/matter/log',
                'Open Updater log': '/system/services/updater/log',
                'Open Log reader log': '/system/services/logReader/log',
                'Open Archiver log': '/system/services/archiver/log',
            })
        })

        it('is hidden from a Member', async () => {
            const controller = home()
            controller.role = 'member'
            controller.systemStatus.services = everyService
            renderWithController(<SystemDashboard />, controller)

            await screen.findByRole('list', { name: 'Services' })
            await waitFor(() =>
                expect(controller.sessionRequests).not.toHaveLength(0)
            )
            expect(
                screen.queryByRole('link', { name: /log$/ })
            ).not.toBeInTheDocument()
        })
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

    it('greys the last-known readings once disconnected, even without an unreachable report', async () => {
        const controller = home()
        renderWithController(
            <>
                <SystemDashboard />
                <ReadDevices />
            </>,
            controller
        )
        await screen.findByText('12.5%')

        controller.revokeAccessClient(DASHBOARD_ACCESS_CLIENT_ID)
        fireEvent.click(screen.getByRole('button', { name: 'Read devices' }))

        await waitFor(() =>
            expect(
                screen.getByRole('region', { name: 'System readings' })
            ).toHaveAttribute('data-stale', 'true')
        )
        expect(screen.queryByText('Controller unreachable')).toBeNull()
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

    describe('Health trend', () => {
        it('charts the four series and a timeline of service status changes', async () => {
            vi.useFakeTimers({ toFake: ['Date'] })
            vi.setSystemTime(new Date('2026-11-30T14:05:00Z'))
            const controller = home()
            controller.healthTrend = {
                samples: [
                    sample('2026-11-30T14:02:00Z'),
                    sample('2026-11-30T14:03:00Z'),
                    sample('2026-11-30T14:04:00Z', {
                        cpuPercent: 37.5,
                        cpuTemperatureCelsius: null,
                        memoryUsedBytes: 6 * gib,
                        diskUsedBytes: 120 * gib,
                    }),
                ],
                events: [
                    {
                        service: 'core',
                        status: 'up',
                        at: '2026-11-29T10:00:00Z',
                    },
                    {
                        service: 'zigbee',
                        status: 'down',
                        at: '2026-11-30T13:00:00Z',
                    },
                    {
                        service: 'zigbee',
                        status: 'up',
                        at: '2026-11-30T13:30:00Z',
                    },
                ],
            }
            renderWithController(<SystemDashboard />, controller)

            expect(
                await within(
                    await screen.findByRole('figure', { name: 'CPU trend' })
                ).findByText('Latest 37.5%')
            ).toBeInTheDocument()
            expect(
                within(trendFigure('CPU temperature trend')).getByText(
                    'Latest Unavailable'
                )
            ).toBeInTheDocument()
            expect(
                within(trendFigure('Memory trend')).getByText('Latest 6.0 GB')
            ).toBeInTheDocument()
            expect(
                within(trendFigure('Disk trend')).getByText('Latest 120.0 GB')
            ).toBeInTheDocument()

            expect(timeline('Zigbee')).toEqual([
                'unknown: No record for 22 h 55 min',
                'down: Down for 30 min',
                'up: Up for 35 min',
            ])
            expect(timeline('Core')).toEqual(['up: Up for 1 d'])
            expect(timeline('PostgreSQL')).toEqual(['up: Up for 1 d'])
            expect(controller.healthTrendRequests).toEqual([
                { via: 'lan', since: undefined },
            ])
        })

        it('appends only points newer than the last one it has, once a minute', async () => {
            vi.useFakeTimers({
                toFake: ['Date', 'setInterval', 'clearInterval'],
            })
            vi.setSystemTime(new Date('2026-11-30T14:04:30Z'))
            const controller = home()
            controller.healthTrend = {
                samples: [
                    sample('2026-11-30T14:03:00Z'),
                    sample('2026-11-30T14:04:00Z', { cpuPercent: 30 }),
                ],
                events: [],
            }
            renderWithController(<SystemDashboard />, controller)
            expect(
                await within(
                    await screen.findByRole('figure', { name: 'CPU trend' })
                ).findByText('Latest 30%')
            ).toBeInTheDocument()

            controller.healthTrend.samples.push(
                sample('2026-11-30T14:05:00Z', { cpuPercent: 45 })
            )
            controller.healthTrend.events.push({
                service: 'zigbee',
                status: 'degraded',
                at: '2026-11-30T14:05:10Z',
            })
            await act(async () => {
                vi.advanceTimersByTime(HEALTH_TREND_POLL_MS)
            })

            expect(
                await within(trendFigure('CPU trend')).findByText('Latest 45%')
            ).toBeInTheDocument()
            expect(controller.healthTrendRequests).toEqual([
                { via: 'lan', since: undefined },
                { via: 'lan', since: '2026-11-30T14:04:00Z' },
            ])
            expect(timeline('Zigbee').at(-1)).toBe(
                'degraded: Degraded for under a minute'
            )
        })

        it('says when the Health trend could not be read, and recovers on a later poll', async () => {
            vi.useFakeTimers({
                toFake: ['Date', 'setInterval', 'clearInterval'],
            })
            vi.setSystemTime(new Date('2026-11-30T14:04:30Z'))
            const controller = home()
            controller.healthTrend = {
                samples: [sample('2026-11-30T14:04:00Z', { cpuPercent: 30 })],
                events: [],
            }
            controller.membershipActive = false
            renderWithController(<SystemDashboard />, controller)

            const trend = await screen.findByRole('region', {
                name: 'Health trend',
            })
            expect(
                await within(trend).findByText(
                    'The Health trend could not be read'
                )
            ).toBeInTheDocument()
            expect(within(trend).queryByRole('figure')).not.toBeInTheDocument()

            controller.membershipActive = true
            await act(async () => {
                vi.advanceTimersByTime(HEALTH_TREND_POLL_MS)
            })

            expect(
                await within(trendFigure('CPU trend')).findByText('Latest 30%')
            ).toBeInTheDocument()
            expect(
                within(trend).queryByText('The Health trend could not be read')
            ).not.toBeInTheDocument()
        })

        it('shows an empty Health trend, as after a restore, as an empty state', async () => {
            const controller = home()
            renderWithController(<SystemDashboard />, controller)

            const trend = await screen.findByRole('region', {
                name: 'Health trend',
            })
            expect(
                await within(trend).findByText('No Health trend yet')
            ).toBeInTheDocument()
            expect(within(trend).queryByRole('figure')).not.toBeInTheDocument()
            expect(screen.queryByRole('alert')).not.toBeInTheDocument()
            expect(timeline('Zigbee')).toEqual(['up: Up for 1 d'])
        })
    })
})
