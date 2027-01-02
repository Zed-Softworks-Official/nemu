import { useController } from '@nemu/controller'
import { FakeController, fakeServiceReport } from '@nemu/controller/testing'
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
            expect(within(disk).getByText('Unknown')).toBeInTheDocument()
        })
    }

    it.each([
        ['the nemuOS version', '0.2.0', '0.2.0'],
        ['an unknown nemuOS version', null, 'Unknown'],
    ])('shows %s beside the Platform version', async (_case, osVersion, shown) => {
        const controller = home()
        controller.systemStatus.identity.osVersion = osVersion
        renderWithController(<SystemDashboard />, controller)

        const label = await screen.findByText('nemuOS version')
        expect(label.nextElementSibling).toHaveTextContent(shown)
        expect(
            screen.getByText('Platform version').nextElementSibling
        ).toHaveTextContent('0.3.0')
    })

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

    it('tells a missing Zigbee coordinator from one whose service is down', async () => {
        const controller = home()
        controller.takeServiceDown('zigbee')
        controller.systemStatus.zigbeeCoordinator = 'notFound'
        const { unmount } = renderWithController(
            <SystemDashboard />,
            controller
        )

        expect(
            await screen.findByText(/^No Zigbee coordinator found/)
        ).toBeInTheDocument()

        unmount()
        controller.systemStatus.zigbeeCoordinator = 'found'
        renderWithController(<SystemDashboard />, controller)

        expect(
            await screen.findByText(/^The Zigbee coordinator is plugged in/)
        ).toBeInTheDocument()
        expect(
            screen.queryByText(/^No Zigbee coordinator found/)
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
        expect(within(temperature).getByText('Unknown')).toBeInTheDocument()
        expect(within(temperature).queryByText(/0/)).not.toBeInTheDocument()
    })

    it('lists every service the Controller reports with how long it has been in that state', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(new Date('2026-11-30T14:05:00Z'))
        const controller = home()
        controller.systemStatus.services = [
            fakeServiceReport({
                service: 'zigbee',
                status: 'down',
                since: '2026-11-30T14:00:00Z',
            }),
            fakeServiceReport({
                service: 'convexLink',
                status: 'degraded',
                since: '2026-11-30T12:00:00Z',
            }),
            fakeServiceReport({
                service: 'solarInverter',
                status: 'up',
                since: '2026-11-28T11:00:00Z',
            }),
        ]
        renderWithController(<SystemDashboard />, controller)

        const services = within(
            await screen.findByRole('list', { name: 'Services' })
        )
        const rows = services.getAllByRole('listitem')
        expect(rows.map((row) => row.textContent)).toEqual([
            'Zigbeefor 5 minDownThe Zigbee coordinator is plugged in, but the Zigbee service is down.',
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
            'restarter',
            'relayLink',
            'convexLink',
            'wifi',
        ].map((service) =>
            fakeServiceReport({
                service,
                status: 'up',
                since: '2026-11-30T14:00:00Z',
            })
        )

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
                'Open Restarter log': '/system/services/restarter/log',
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

    describe('Restarting a service', () => {
        const pollingClock = {
            toFake: ['setInterval', 'clearInterval'] as (
                | 'setInterval'
                | 'clearInterval'
            )[],
        }

        function homeWithZigbeeDown(role: 'owner' | 'member' = 'owner') {
            const controller = home()
            controller.role = role
            controller.takeServiceDown('zigbee')
            return controller
        }

        async function row(name: string): Promise<HTMLElement> {
            const services = await screen.findByRole('list', {
                name: 'Services',
            })
            const found = within(services)
                .getAllByRole('listitem')
                .find((item) => item.textContent?.startsWith(name))
            if (!found) throw new Error(`No ${name} row`)
            return found
        }

        async function confirmRestart(): Promise<void> {
            fireEvent.click(
                await screen.findByRole('button', { name: 'Restart Zigbee' })
            )
            const dialog = await screen.findByRole('alertdialog')
            fireEvent.click(
                within(dialog).getByRole('button', { name: 'Restart' })
            )
        }

        const poll = () =>
            act(async () => {
                vi.advanceTimersByTime(SYSTEM_STATUS_POLL_MS)
            })

        it('is offered to an Owner only on services that are down and restartable', async () => {
            const controller = homeWithZigbeeDown()
            controller.takeServiceDown('core')
            controller.takeServiceDown('postgresql')
            renderWithController(<SystemDashboard />, controller)

            await screen.findByRole('button', { name: 'Restart Zigbee' })
            expect(
                screen
                    .getAllByRole('button', { name: /^Restart/ })
                    .map((button) => button.getAttribute('aria-label'))
            ).toEqual(['Restart Zigbee'])
        })

        it('is hidden from a Member', async () => {
            const controller = homeWithZigbeeDown('member')
            renderWithController(<SystemDashboard />, controller)

            await screen.findByRole('list', { name: 'Services' })
            await waitFor(() =>
                expect(controller.sessionRequests).not.toHaveLength(0)
            )
            expect(
                screen.queryByRole('button', { name: /^Restart/ })
            ).not.toBeInTheDocument()
        })

        it('is hidden while the readings are not live', async () => {
            const controller = homeWithZigbeeDown()
            renderWithController(
                <>
                    <SystemDashboard />
                    <ReadDevices />
                </>,
                controller
            )
            await screen.findByRole('button', { name: 'Restart Zigbee' })

            controller.revokeAccessClient(DASHBOARD_ACCESS_CLIENT_ID)
            fireEvent.click(
                screen.getByRole('button', { name: 'Read devices' })
            )

            await waitFor(() =>
                expect(
                    screen.queryByRole('button', { name: 'Restart Zigbee' })
                ).not.toBeInTheDocument()
            )
        })

        it('names the effect and restarts nothing until confirmed', async () => {
            const controller = homeWithZigbeeDown()
            renderWithController(<SystemDashboard />, controller)

            fireEvent.click(
                await screen.findByRole('button', { name: 'Restart Zigbee' })
            )
            const dialog = await screen.findByRole('alertdialog', {
                name: 'Restart Zigbee?',
            })
            expect(
                within(dialog).getByText(
                    'Zigbee Devices stay unavailable until it’s back.'
                )
            ).toBeInTheDocument()
            fireEvent.click(
                within(dialog).getByRole('button', { name: 'Cancel' })
            )

            await waitFor(() =>
                expect(
                    screen.queryByRole('alertdialog')
                ).not.toBeInTheDocument()
            )
            expect(controller.serviceRestarts).toEqual([])
        })

        for (const lanReachable of [true, false]) {
            it(`shows the restart until the service is up over ${lanReachable ? 'LAN' : 'Relay'}`, async () => {
                vi.useFakeTimers(pollingClock)
                const controller = homeWithZigbeeDown()
                controller.lanReachable = lanReachable
                renderWithController(<SystemDashboard />, controller)

                await confirmRestart()

                const zigbee = await row('Zigbee')
                expect(
                    await within(zigbee).findByText('By an Owner', {
                        exact: false,
                    })
                ).toBeInTheDocument()
                expect(
                    within(zigbee).getByText('Restarting…')
                ).toBeInTheDocument()
                expect(
                    within(zigbee).queryByRole('button')
                ).not.toBeInTheDocument()
                expect(controller.serviceRestarts).toEqual([
                    { via: lanReachable ? 'lan' : 'relay', service: 'zigbee' },
                ])

                controller.finishServiceRestart('zigbee', 'worked')
                await poll()

                expect(
                    await within(zigbee).findByText('Restart worked')
                ).toBeInTheDocument()
                expect(within(zigbee).getByText('Up')).toBeInTheDocument()
            })
        }

        it('points at the Service log when the restart didn’t help, and offers another', async () => {
            vi.useFakeTimers(pollingClock)
            const controller = homeWithZigbeeDown()
            renderWithController(<SystemDashboard />, controller)
            await confirmRestart()
            const zigbee = await row('Zigbee')
            await within(zigbee).findByText('Restarting…')

            await waitFor(() =>
                expect(controller.serviceRestarts).toHaveLength(1)
            )
            controller.finishServiceRestart('zigbee', 'failed')
            await poll()

            expect(
                await within(zigbee).findByText('Restart didn’t help')
            ).toBeInTheDocument()
            expect(
                within(zigbee).getByRole('link', {
                    name: 'See the Service log',
                })
            ).toHaveAttribute('href', '/system/services/zigbee/log')
            expect(
                within(zigbee).getByRole('button', { name: 'Restart Zigbee' })
            ).toBeEnabled()
        })

        it('says how to bring the Restarter back when it does not answer', async () => {
            const controller = homeWithZigbeeDown()
            controller.serviceRestartRefusal = 'restarter_unavailable'
            renderWithController(<SystemDashboard />, controller)

            await confirmRestart()

            const alert = await within(await row('Zigbee')).findByRole('alert')
            expect(alert).toHaveTextContent('The Restarter isn’t available')
            expect(
                within(alert).getByText('sudo systemctl restart nemu-restarter')
            ).toBeInTheDocument()
        })

        it('says why a restart was refused, until the next one is accepted', async () => {
            const controller = homeWithZigbeeDown()
            controller.serviceRestartRefusal = 'update_running'
            renderWithController(<SystemDashboard />, controller)
            await confirmRestart()
            expect(
                await screen.findByText(
                    'An Update is running. Try again after it.'
                )
            ).toBeInTheDocument()

            controller.serviceRestartRefusal = null
            await waitFor(() =>
                expect(
                    screen.getByRole('button', { name: 'Restart Zigbee' })
                ).toBeEnabled()
            )
            await confirmRestart()

            await within(await row('Zigbee')).findByText('Restarting…')
            expect(
                screen.queryByText('An Update is running. Try again after it.')
            ).not.toBeInTheDocument()
        })

        it('shows a Member the latest restart, and when automatic ones stopped', async () => {
            vi.useFakeTimers({ toFake: ['Date'] })
            vi.setSystemTime(new Date('2026-11-30T14:05:00Z'))
            const controller = home()
            controller.role = 'member'
            controller.systemStatus.services = [
                fakeServiceReport({
                    service: 'zigbee',
                    status: 'down',
                    since: '2026-11-30T12:00:00Z',
                    restartable: true,
                    latestRestart: {
                        trigger: 'automatic',
                        startedAt: '2026-11-30T14:00:00Z',
                        outcome: 'failed',
                        finishedAt: '2026-11-30T14:02:00Z',
                    },
                    gaveUp: true,
                }),
                fakeServiceReport({
                    service: 'matter',
                    since: '2026-11-30T13:05:00Z',
                    latestRestart: {
                        trigger: 'owner',
                        startedAt: '2026-11-30T13:05:00Z',
                        outcome: 'worked',
                        finishedAt: '2026-11-30T13:05:20Z',
                    },
                }),
            ]
            renderWithController(<SystemDashboard />, controller)

            const zigbee = await row('Zigbee')
            expect(
                within(zigbee).getByText(
                    'Automatic restarts stopped after 3 tries'
                )
            ).toBeInTheDocument()
            expect(
                within(zigbee).getByText('Automatic, 5 min ago')
            ).toBeInTheDocument()
            expect(within(zigbee).queryByRole('link')).not.toBeInTheDocument()
            const matter = await row('Matter adapter')
            expect(within(matter).getByText('Restart worked')).toBeVisible()
            expect(
                within(matter).getByText('By an Owner, 1 h ago')
            ).toBeInTheDocument()
        })
    })

    it('keeps the last-known readings, marked stale, while the Controller is unreachable', async () => {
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
        const title = await screen.findByText('Can’t reach the Controller')
        const banner = title.closest('[role="status"]')
        if (!(banner instanceof HTMLElement)) throw new Error('No banner')
        expect(
            within(banner).getByText(
                'Home network: reachable from this browser'
            )
        ).toBeInTheDocument()
        expect(
            within(banner).getByText('Relay: not reachable from this browser')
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

    it('marks the last-known readings stale once disconnected, even without an unreachable report', async () => {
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
        expect(screen.queryByText('Can’t reach the Controller')).toBeNull()
        expect(
            screen.getByText('Last updated less than a minute ago.')
        ).toBeInTheDocument()
    })

    it('shows Home-network reach as unknown when this browser can’t tell', async () => {
        const controller = home()
        controller.lanReachable = false
        controller.relayReachable = false
        controller.clientNetwork.homeNetworkSignal = false
        renderWithController(<SystemDashboard />, controller)
        const title = await screen.findByText('Can’t reach the Controller')
        const banner = title.closest('[role="status"]')
        if (!(banner instanceof HTMLElement)) throw new Error('No banner')
        expect(
            within(banner).getByText('Home network: unknown from this browser')
        ).toBeInTheDocument()
        expect(
            within(banner).getByText('Relay: reachable from this browser')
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

    it('shows a placeholder while it connects, rather than an empty page', async () => {
        const { container } = renderWithController(<SystemDashboard />, home())
        expect(
            container.querySelector('[data-slot="skeleton"]')
        ).toBeInTheDocument()
        expect(await screen.findByText('12.5%')).toBeInTheDocument()
    })

    it('retries a failed read on request', async () => {
        const controller = home()
        controller.membershipActive = false
        renderWithController(<SystemDashboard />, controller)
        expect(
            await screen.findByText('Couldn’t load the System status')
        ).toBeInTheDocument()

        controller.membershipActive = true
        fireEvent.click(
            within(
                screen
                    .getByText('Couldn’t load the System status')
                    .closest<HTMLElement>('[role="alert"]') ?? document.body
            ).getByRole('button', { name: 'Try again' })
        )
        expect(await screen.findByText('12.5%')).toBeInTheDocument()
        await waitFor(() =>
            expect(
                screen.queryByText('Couldn’t load the System status')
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
                    'Latest Unknown'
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
                await within(trend).findByText('Couldn’t load the Health trend')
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
                within(trend).queryByText('Couldn’t load the Health trend')
            ).not.toBeInTheDocument()
        })

        it('keeps the last Health trend and says so when a later poll fails', async () => {
            vi.useFakeTimers({
                toFake: ['Date', 'setInterval', 'clearInterval'],
            })
            vi.setSystemTime(new Date('2026-11-30T14:04:30Z'))
            const controller = home()
            controller.healthTrend = {
                samples: [sample('2026-11-30T14:04:00Z', { cpuPercent: 30 })],
                events: [],
            }
            renderWithController(<SystemDashboard />, controller)
            await within(
                await screen.findByRole('figure', { name: 'CPU trend' })
            ).findByText('Latest 30%')
            const trend = screen.getByRole('region', { name: 'Health trend' })

            const read = vi
                .spyOn(controller, 'readHealthTrend')
                .mockImplementation(() => {
                    throw new Error('The Controller didn’t answer.')
                })
            await act(async () => {
                vi.advanceTimersByTime(HEALTH_TREND_POLL_MS)
            })
            expect(
                await within(trend).findByText(
                    'Couldn’t refresh the Health trend'
                )
            ).toBeInTheDocument()
            expect(
                within(trendFigure('CPU trend')).getByText('Last known 30%')
            ).toBeInTheDocument()

            read.mockRestore()
            await act(async () => {
                vi.advanceTimersByTime(HEALTH_TREND_POLL_MS)
            })
            await waitFor(() =>
                expect(
                    within(trend).queryByText(
                        'Couldn’t refresh the Health trend'
                    )
                ).toBeNull()
            )
        })

        it('reads the Health trend again on request', async () => {
            const controller = home()
            controller.healthTrend = {
                samples: [sample(new Date().toISOString())],
                events: [],
            }
            controller.membershipActive = false
            renderWithController(<SystemDashboard />, controller)
            const trend = await screen.findByRole('region', {
                name: 'Health trend',
            })
            const again = await within(trend).findByRole('button', {
                name: 'Try again',
            })

            controller.membershipActive = true
            fireEvent.click(again)

            expect(
                await within(trend).findByRole('figure', { name: 'CPU trend' })
            ).toBeInTheDocument()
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
