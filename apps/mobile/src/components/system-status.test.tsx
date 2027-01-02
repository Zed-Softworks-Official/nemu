import { useController } from '@nemu/controller'
import { FakeController, fakeServiceReport } from '@nemu/controller/testing'
import type { LoggedService, SessionRole, SystemStatus } from '@nemu/protocol'
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from '@testing-library/react-native'
import { AccessibilityInfo } from 'react-native'

import { HomeSessionProvider, type MobileHome } from '~/components/home-session'
import { MembershipRoleProvider } from '~/components/membership-role'
import { SystemStatusView } from '~/components/system-status'
import { Button } from '~/components/ui/button'
import { pairedServices } from '~/test/home-session-services'

const LAKE: MobileHome = { controllerId: 'lake', name: 'Lake House' }
const READ_AT = new Date('2026-11-30T12:05:00Z')

function Reprobe() {
    const { reprobe } = useController()
    return <Button onPress={() => void reprobe()} title="Reprobe" />
}

async function renderSystem(
    controller: FakeController,
    {
        clock = { now: READ_AT },
        refreshEveryMs = 60_000,
        onOpenServiceLog = () => {},
    }: {
        clock?: { now: Date }
        refreshEveryMs?: number
        onOpenServiceLog?: (service: LoggedService) => void
    } = {}
) {
    const { services } = await pairedServices(controller)
    await render(
        <HomeSessionProvider homes={[LAKE]} services={services}>
            <MembershipRoleProvider>
                <SystemStatusView
                    now={() => clock.now}
                    onOpenServiceLog={onOpenServiceLog}
                    refreshEveryMs={refreshEveryMs}
                />
            </MembershipRoleProvider>
            <Reprobe />
        </HomeSessionProvider>
    )
}

function lake(
    role: SessionRole,
    reachable: { lanReachable: boolean; relayReachable?: boolean }
): FakeController {
    return new FakeController({
        controllerId: 'lake',
        name: 'Lake House',
        acceptedAccessClients: ['phone'],
        role,
        ...reachable,
    })
}

describe.each([
    ['LAN', 'lan', true],
    ['Relay', 'relay', false],
] as const)('System screen over %s', (_label, mode, lanReachable) => {
    it.each([
        ['an Owner', 'owner'],
        ['a Member', 'member'],
    ] as const)('shows %s the Controller readings and services', async (_who, role) => {
        const controller = lake(role, { lanReachable })
        await renderSystem(controller)

        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()
        expect(screen.getByLabelText('CPU temperature: 48.5 °C')).toBeTruthy()
        expect(screen.getByLabelText('Memory: 2.0 GB of 8.0 GB')).toBeTruthy()
        expect(
            screen.getByLabelText('Disk used: 8.0 GB of 32.0 GB')
        ).toBeTruthy()
        expect(screen.getByLabelText('Disk free: 24.0 GB')).toBeTruthy()
        expect(screen.getByLabelText('Database size: 256.0 MB')).toBeTruthy()
        expect(
            screen.getByLabelText('History: 128.0 MB of 2.0 GB')
        ).toBeTruthy()
        expect(screen.getByLabelText('Free-space floor: 8.0 GB')).toBeTruthy()
        expect(screen.getByLabelText('Platform version: 0.3.0')).toBeTruthy()
        expect(screen.getByLabelText('nemuOS version: 0.2.0')).toBeTruthy()
        expect(screen.getByLabelText('Release channel: Stable')).toBeTruthy()
        expect(screen.getByLabelText('Core uptime: 10 min')).toBeTruthy()
        expect(screen.getByLabelText('Host uptime: 1 h')).toBeTruthy()
        expect(
            screen.getByLabelText('Controller ID: nemu_00000000feedbeef')
        ).toBeTruthy()
        expect(
            screen.getByLabelText('Hardware: Raspberry Pi 5 Model B Rev 1.0')
        ).toBeTruthy()
        expect(screen.getByLabelText('Core: Up for 5 min')).toBeTruthy()
        expect(screen.getByLabelText('PostgreSQL: Up for 5 min')).toBeTruthy()
        expect(screen.getByLabelText('Relay link: Up for 5 min')).toBeTruthy()
        expect(screen.queryByText(/trend/i)).toBeNull()
        expect(controller.systemStatusRequests).toEqual([mode])
    })
})

describe('System screen readings', () => {
    it('shows a synchronized Controller clock', async () => {
        await renderSystem(lake('member', { lanReachable: true }))

        expect(await screen.findByLabelText('Clock: Synchronized')).toBeTruthy()
        expect(screen.queryByText(/are paused/)).toBeNull()
    })

    it('warns that time-based Automations are paused while the clock is not trustworthy', async () => {
        const controller = lake('owner', { lanReachable: false })
        controller.systemStatus.trustworthyTime = false
        await renderSystem(controller)

        expect(
            await screen.findByLabelText('Clock: Not synchronized, warning')
        ).toBeTruthy()
        expect(
            screen.getByText(
                'Time-based Automations are paused until the Controller clock synchronizes.'
            )
        ).toBeTruthy()
    })

    it('says when a restore replaced this Controller', async () => {
        const controller = lake('owner', { lanReachable: true })
        controller.systemStatus.replaced = true
        await renderSystem(controller)

        expect(
            await screen.findByText(
                'This Controller was replaced: its Home was restored onto another Controller, so it no longer reaches Nemu’s cloud.'
            )
        ).toBeTruthy()
    })

    it('colours each reading by the level the Controller sets', async () => {
        const controller = lake('member', { lanReachable: true })
        controller.systemStatus.host.cpuTemperature = {
            value: 81,
            unit: 'celsius',
            level: 'critical',
        }
        controller.systemStatus.host.memoryUsed = {
            value: 7.5e9,
            unit: 'bytes',
            level: 'warning',
        }
        controller.systemStatus.services[1] = fakeServiceReport({
            service: 'postgresql',
            status: 'down',
            since: '2026-11-30T12:03:00Z',
        })
        await renderSystem(controller)

        expect(
            await screen.findByLabelText('CPU temperature: 81 °C, critical')
        ).toBeTruthy()
        expect(
            screen.getByLabelText('Memory: 7.0 GB of 8.0 GB, warning')
        ).toBeTruthy()
        expect(
            screen.getByLabelText('PostgreSQL: Down for 2 min, critical')
        ).toBeTruthy()
        expect(tone('CPU temperature')).toContain('text-destructive')
        expect(tone('Memory')).toContain('text-warning')
        expect(tone('PostgreSQL')).toContain('text-destructive')
        expect(tone('CPU')).toContain('text-foreground')
    })

    it.each([
        ['notFound', /^No Zigbee coordinator found/],
        ['found', /^The Zigbee coordinator is plugged in/],
    ] as const)('says why Zigbee is down when its coordinator is %s', async (coordinator, note) => {
        const controller = lake('member', { lanReachable: true })
        controller.takeServiceDown('zigbee')
        controller.systemStatus.zigbeeCoordinator = coordinator
        await renderSystem(controller)

        expect(await screen.findByText(note)).toBeTruthy()
        expect(screen.getAllByText(/Zigbee coordinator/)).toHaveLength(1)
    })

    it('says a missing sensor is unavailable instead of showing 0', async () => {
        const controller = lake('member', { lanReachable: true })
        controller.systemStatus.host.cpuTemperature = {
            value: null,
            unit: 'celsius',
            level: 'unavailable',
        }
        await renderSystem(controller)

        expect(
            await screen.findByLabelText('CPU temperature: Unknown')
        ).toBeTruthy()
        expect(tone('CPU temperature')).toContain('text-muted-foreground')
        expect(screen.queryByText(/^0 °C$/)).toBeNull()
    })

    it('says the nemuOS version is unknown when the Controller sends none', async () => {
        const controller = lake('member', { lanReachable: true })
        controller.systemStatus.identity.osVersion = null
        await renderSystem(controller)

        expect(
            await screen.findByLabelText('nemuOS version: Unknown')
        ).toBeTruthy()
    })

    it('shows a service it does not know under its own name', async () => {
        const controller = lake('member', { lanReachable: true })
        controller.systemStatus.services.push(
            fakeServiceReport({
                service: 'convexLink',
                status: 'degraded',
                since: '2026-11-30T11:05:00Z',
            })
        )
        controller.systemStatus.services.push(
            fakeServiceReport({
                service: 'threadBorderRouter',
                status: 'up',
                since: '2026-11-30T12:05:00Z',
            })
        )
        await renderSystem(controller)

        expect(
            await screen.findByLabelText(
                'Convex link: Degraded for 1 h, warning'
            )
        ).toBeTruthy()
        expect(
            screen.getByLabelText('Thread border router: Up for under a minute')
        ).toBeTruthy()
    })
})

function tone(label: string): string {
    return String(screen.getByTestId(`${label} value`).props.className)
}

describe('System screen refresh', () => {
    it('reads the System status again while open', async () => {
        const controller = lake('member', { lanReachable: true })
        await renderSystem(controller, { refreshEveryMs: 20 })
        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()

        controller.systemStatus.host.cpu = {
            value: 95,
            unit: 'percent',
            level: 'warning',
        }

        expect(await screen.findByLabelText('CPU: 95%, warning')).toBeTruthy()
        expect(screen.getByText('95% · Warning')).toBeTruthy()
    })

    it('reads once per refresh interval on its own clock', async () => {
        const controller = lake('member', { lanReachable: true })
        const { services } = await pairedServices(controller)
        await render(
            <HomeSessionProvider homes={[LAKE]} services={services}>
                <MembershipRoleProvider>
                    <SystemStatusView onOpenServiceLog={() => {}} />
                </MembershipRoleProvider>
            </HomeSessionProvider>
        )
        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()
        await new Promise((resolve) => setTimeout(resolve, 100))

        expect(controller.systemStatusRequests).toEqual(['lan'])
    })

    it('does not read while the screen is not in focus', async () => {
        const controller = lake('member', { lanReachable: true })
        const { services } = await pairedServices(controller)
        await render(
            <HomeSessionProvider homes={[LAKE]} services={services}>
                <MembershipRoleProvider>
                    <SystemStatusView
                        active={false}
                        onOpenServiceLog={() => {}}
                        refreshEveryMs={20}
                    />
                </MembershipRoleProvider>
            </HomeSessionProvider>
        )
        await new Promise((resolve) => setTimeout(resolve, 100))

        expect(controller.systemStatusRequests).toEqual([])
    })
})

describe('System screen while the Controller is unreachable', () => {
    it('says so, with this phone’s own reachability, over greyed last-known readings', async () => {
        const controller = lake('member', { lanReachable: true })
        const clock = { now: READ_AT }
        await renderSystem(controller, { clock })
        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()

        clock.now = new Date('2026-11-30T12:08:00Z')
        controller.goOffline()
        await fireEvent.press(screen.getByText('Reprobe'))

        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeTruthy()
        expect(
            screen.getByText(/This phone reaches the Home network\./)
        ).toBeTruthy()
        expect(screen.getByText(/This phone reaches the Relay\./)).toBeTruthy()
        expect(screen.getByText('Last updated 3 min ago')).toBeTruthy()
        expect(screen.getByLabelText('CPU: 12.5%, last known')).toBeTruthy()
        expect(tone('CPU')).toContain('text-muted-foreground')
        expect(screen.queryByLabelText('CPU: 12.5%')).toBeNull()
    })

    it('keeps the age of the last readings current', async () => {
        const controller = lake('member', { lanReachable: true })
        controller.systemStatus.services = [
            fakeServiceReport({
                service: 'zigbee',
                latestRestart: {
                    trigger: 'owner',
                    startedAt: '2026-11-30T12:00:00Z',
                    outcome: 'worked',
                    finishedAt: '2026-11-30T12:00:20Z',
                },
            }),
        ]
        const clock = { now: READ_AT }
        await renderSystem(controller, { clock, refreshEveryMs: 20 })
        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()
        controller.goOffline()
        await fireEvent.press(screen.getByText('Reprobe'))
        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeTruthy()

        clock.now = new Date('2026-11-30T12:10:00Z')

        expect(await screen.findByText('Last updated 5 min ago')).toBeTruthy()
        expect(
            screen.getByLabelText(
                'Zigbee: Restart worked, By an Owner, 10 min ago'
            )
        ).toBeTruthy()
    })

    it('says when this phone reaches neither network', async () => {
        const controller = lake('member', {
            lanReachable: false,
            relayReachable: false,
        })
        controller.clientNetwork.homeNetwork = false
        controller.clientNetwork.relay = false
        await renderSystem(controller)

        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeTruthy()
        expect(
            screen.getByText(/This phone is not on the Home network\./)
        ).toBeTruthy()
        expect(
            screen.getByText(/This phone can’t reach the Relay\./)
        ).toBeTruthy()
        expect(screen.queryByLabelText(/^CPU:/)).toBeNull()
        expect(controller.systemStatusRequests).toEqual([])
    })

    it('says when this phone can’t tell whether it is on the Home network', async () => {
        const controller = lake('member', {
            lanReachable: false,
            relayReachable: false,
        })
        controller.clientNetwork.homeNetworkSignal = false
        await renderSystem(controller)

        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeTruthy()
        expect(
            screen.getByText(
                /This phone can’t tell whether it is on the Home network\./
            )
        ).toBeTruthy()
        expect(screen.getByText(/This phone reaches the Relay\./)).toBeTruthy()
    })

    it('reaches for the Controller again on Try again', async () => {
        const controller = lake('member', {
            lanReachable: false,
            relayReachable: false,
        })
        await renderSystem(controller)
        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeTruthy()

        controller.lanReachable = true
        await fireEvent.press(screen.getByRole('button', { name: 'Try again' }))

        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()
        expect(screen.queryByText('Can’t reach the Controller')).toBeNull()
    })

    it('goes live again once the Controller answers', async () => {
        const controller = lake('member', { lanReachable: true })
        await renderSystem(controller)
        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()
        controller.goOffline()
        await fireEvent.press(screen.getByText('Reprobe'))
        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeTruthy()

        controller.lanReachable = true
        await fireEvent.press(screen.getByText('Reprobe'))

        await waitFor(() =>
            expect(screen.queryByText('Can’t reach the Controller')).toBeNull()
        )
        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()
    })
})

describe('System screen when the read fails', () => {
    it('says so and greys out the last readings', async () => {
        const controller = lake('member', { lanReachable: true })
        await renderSystem(controller, { refreshEveryMs: 20 })
        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()

        controller.readSystemStatus = () => {
            throw new Error('The Controller did not answer')
        }

        expect(
            await screen.findByText('The Controller did not answer')
        ).toBeTruthy()
        expect(screen.getByLabelText('CPU: 12.5%, last known')).toBeTruthy()
    })

    it('offers to try the first read again', async () => {
        const controller = lake('member', { lanReachable: true })
        const { readSystemStatus } = controller
        controller.readSystemStatus = () => {
            throw new Error('The Controller did not answer')
        }
        await renderSystem(controller)
        expect(
            await screen.findByText('Couldn’t load the System status')
        ).toBeTruthy()

        controller.readSystemStatus = readSystemStatus
        await fireEvent.press(screen.getByRole('button', { name: 'Try again' }))

        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()
        expect(screen.queryByText('Couldn’t load the System status')).toBeNull()
    })
})

describe('Restarting a service', () => {
    const RESTART = { name: 'Restart Zigbee' }

    function homeWithZigbeeDown(
        role: SessionRole = 'owner',
        lanReachable = true
    ): FakeController {
        const controller = lake(role, { lanReachable })
        controller.takeServiceDown('zigbee')
        return controller
    }

    async function confirmRestart(): Promise<void> {
        await fireEvent.press(await screen.findByRole('button', RESTART))
        await fireEvent.press(screen.getByRole('button', RESTART))
    }

    it('is offered to an Owner only on services that are down and restartable', async () => {
        const controller = homeWithZigbeeDown()
        controller.takeServiceDown('core')
        controller.takeServiceDown('postgresql')
        await renderSystem(controller)

        await screen.findByRole('button', RESTART)
        expect(
            screen
                .getAllByRole('button', { name: /^Restart/ })
                .map((button) => button.props.accessibilityLabel)
        ).toEqual(['Restart Zigbee'])
    })

    it('is hidden from a Member', async () => {
        const controller = homeWithZigbeeDown('member')
        await renderSystem(controller)

        await screen.findByLabelText(/^Zigbee: Down for/)
        await waitFor(() =>
            expect(controller.sessionRequests).not.toHaveLength(0)
        )
        expect(screen.queryByRole('button', { name: /^Restart/ })).toBeNull()
    })

    it('is hidden while the Controller is unreachable', async () => {
        const controller = homeWithZigbeeDown()
        await renderSystem(controller)
        await screen.findByRole('button', RESTART)

        controller.goOffline()
        await fireEvent.press(screen.getByText('Reprobe'))

        await screen.findByText('Can’t reach the Controller')
        expect(screen.getByLabelText(/^Zigbee: Down for/)).toBeTruthy()
        expect(screen.queryByRole('button', RESTART)).toBeNull()
    })

    it('is hidden while the last read failed', async () => {
        const controller = homeWithZigbeeDown()
        await renderSystem(controller, { refreshEveryMs: 20 })
        await screen.findByRole('button', RESTART)

        controller.readSystemStatus = () => {
            throw new Error('The Controller did not answer')
        }

        await screen.findByText('The Controller did not answer')
        expect(screen.queryByRole('button', RESTART)).toBeNull()
    })

    it('names the effect and restarts nothing until confirmed', async () => {
        const controller = homeWithZigbeeDown()
        await renderSystem(controller)

        await fireEvent.press(await screen.findByRole('button', RESTART))
        expect(screen.getByText('Restart Zigbee?')).toBeTruthy()
        expect(
            screen.getByText('Zigbee Devices stay unavailable until it’s back.')
        ).toBeTruthy()
        await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }))

        expect(screen.queryByText('Restart Zigbee?')).toBeNull()
        expect(screen.getByRole('button', RESTART)).toBeTruthy()
        expect(controller.serviceRestarts).toEqual([])
    })

    it.each([
        ['LAN', 'lan', true],
        ['Relay', 'relay', false],
    ] as const)('shows the restart until the service is up over %s', async (_label, via, lanReachable) => {
        const controller = homeWithZigbeeDown('owner', lanReachable)
        await renderSystem(controller, { refreshEveryMs: 50 })

        await confirmRestart()

        expect(await screen.findByText('Restarting…')).toBeTruthy()
        expect(
            screen.getByLabelText(/^Zigbee: Restarting…, By an Owner, /)
        ).toBeTruthy()
        expect(screen.queryByRole('button', RESTART)).toBeNull()
        expect(controller.serviceRestarts).toEqual([{ via, service: 'zigbee' }])

        controller.finishServiceRestart('zigbee', 'worked')

        expect(await screen.findByText('Restart worked')).toBeTruthy()
        expect(screen.getByLabelText(/^Zigbee: Up for/)).toBeTruthy()
        expect(screen.queryByRole('button', RESTART)).toBeNull()
    })

    it('reads the System status as soon as the Controller accepts', async () => {
        const controller = homeWithZigbeeDown()
        await renderSystem(controller, { refreshEveryMs: 60_000 })

        await confirmRestart()

        expect(await screen.findByText('Restarting…')).toBeTruthy()
        expect(controller.systemStatusRequests).toEqual(['lan', 'lan'])
    })

    it('points at the Service log when the restart didn’t help, and offers another', async () => {
        const controller = homeWithZigbeeDown()
        const opened: LoggedService[] = []
        await renderSystem(controller, {
            refreshEveryMs: 50,
            onOpenServiceLog: (service) => opened.push(service),
        })
        await confirmRestart()
        await screen.findByText('Restarting…')

        controller.finishServiceRestart('zigbee', 'failed')

        expect(await screen.findByText('Restart didn’t help')).toBeTruthy()
        expect(screen.getByRole('button', RESTART)).toBeEnabled()
        await fireEvent.press(
            screen.getByRole('link', { name: 'See the Service log for Zigbee' })
        )
        expect(opened).toEqual(['zigbee'])
    })

    it('opens the Service log from the row without asking for a restart', async () => {
        const controller = homeWithZigbeeDown()
        const opened: LoggedService[] = []
        await renderSystem(controller, {
            onOpenServiceLog: (service) => opened.push(service),
        })

        await fireEvent.press(
            await screen.findByRole('button', { name: /^Zigbee: Down for/ })
        )

        expect(opened).toEqual(['zigbee'])
        expect(screen.queryByText('Restart Zigbee?')).toBeNull()
    })

    it('says how to bring the Restarter back when it does not answer', async () => {
        const controller = homeWithZigbeeDown()
        controller.serviceRestartRefusal = 'restarter_unavailable'
        await renderSystem(controller)

        await confirmRestart()

        expect(
            await screen.findByText(
                'The Restarter isn’t available. Restart it on the Controller, then try again.'
            )
        ).toBeTruthy()
        expect(screen.getByText('Couldn’t restart Zigbee')).toBeTruthy()
        expect(
            screen.getByText('sudo systemctl restart nemu-restarter')
        ).toBeTruthy()
    })

    it('says why a restart was refused, until the next one is accepted', async () => {
        const controller = homeWithZigbeeDown()
        controller.serviceRestartRefusal = 'update_running'
        await renderSystem(controller)
        await confirmRestart()
        expect(
            await screen.findByText('An Update is running. Try again after it.')
        ).toBeTruthy()

        controller.serviceRestartRefusal = null
        await waitFor(() =>
            expect(screen.getByRole('button', RESTART)).toBeEnabled()
        )
        await confirmRestart()

        await screen.findByText('Restarting…')
        expect(
            screen.queryByText('An Update is running. Try again after it.')
        ).toBeNull()
    })

    it('shows a Member the latest restart, and when automatic ones stopped', async () => {
        const controller = lake('member', { lanReachable: true })
        controller.systemStatus.services = [
            fakeServiceReport({
                service: 'zigbee',
                status: 'down',
                restartable: true,
                latestRestart: {
                    trigger: 'automatic',
                    startedAt: '2026-11-30T12:00:00Z',
                    outcome: 'failed',
                    finishedAt: '2026-11-30T12:02:00Z',
                },
                gaveUp: true,
            }),
            fakeServiceReport({
                service: 'matter',
                latestRestart: {
                    trigger: 'owner',
                    startedAt: '2026-11-30T11:05:00Z',
                    outcome: 'worked',
                    finishedAt: '2026-11-30T11:05:20Z',
                },
            }),
        ]
        await renderSystem(controller)

        expect(
            await screen.findByLabelText(
                'Zigbee: Automatic restarts stopped after 3 tries, Automatic, 5 min ago'
            )
        ).toBeTruthy()
        expect(
            screen.getByLabelText(
                'Matter adapter: Restart worked, By an Owner, 1 h ago'
            )
        ).toBeTruthy()
        expect(screen.queryByRole('link')).toBeNull()
        expect(screen.queryByRole('button', { name: /Zigbee/ })).toBeNull()
    })

    it('offers no way to the log of a service that has none', async () => {
        const controller = lake('owner', { lanReachable: true })
        controller.systemStatus.services = [
            fakeServiceReport({
                service: 'threadBorderRouter',
                status: 'down',
                latestRestart: {
                    trigger: 'automatic',
                    startedAt: '2026-11-30T12:00:00Z',
                    outcome: 'failed',
                    finishedAt: '2026-11-30T12:02:00Z',
                },
            }),
        ]
        await renderSystem(controller)

        expect(await screen.findByText('Restart didn’t help')).toBeTruthy()
        expect(screen.queryByRole('link')).toBeNull()
    })

    describe('with a screen reader', () => {
        const announce = jest.spyOn(
            AccessibilityInfo,
            'announceForAccessibility'
        )
        const announced = () => announce.mock.calls.map(([message]) => message)
        beforeEach(() => announce.mockClear())
        afterAll(() => announce.mockRestore())

        it('announces each step of the restart, and nothing on opening the screen', async () => {
            const controller = homeWithZigbeeDown()
            controller.systemStatus.services.push(
                fakeServiceReport({
                    service: 'threadBorderRouter',
                    latestRestart: {
                        trigger: 'automatic',
                        startedAt: '2026-11-30T12:00:00Z',
                        outcome: 'worked',
                        finishedAt: '2026-11-30T12:02:00Z',
                    },
                })
            )
            await renderSystem(controller, { refreshEveryMs: 50 })
            await confirmRestart()
            await screen.findByText('Restarting…')
            expect(announced()).toEqual(['Zigbee: Restarting…'])

            controller.finishServiceRestart('zigbee', 'failed')

            await screen.findByText('Restart didn’t help')
            expect(announced()).toEqual([
                'Zigbee: Restarting…',
                'Zigbee: Restart didn’t help',
            ])
        })

        it('announces why a restart was refused, each time', async () => {
            const controller = homeWithZigbeeDown()
            controller.serviceRestartRefusal = 'backup_running'
            await renderSystem(controller)
            const refused =
                'Zigbee: A Home backup is running. Try again after it.'

            await confirmRestart()
            await waitFor(() => expect(announced()).toEqual([refused]))
            await waitFor(() =>
                expect(screen.getByRole('button', RESTART)).toBeEnabled()
            )
            await confirmRestart()

            await waitFor(() => expect(announced()).toEqual([refused, refused]))
        })
    })
})

describe('System screen reads that overlap', () => {
    function heldReads(controller: FakeController) {
        const answers: ((cpu: number) => Promise<void>)[] = []
        controller.readSystemStatus = () => {
            const status = structuredClone(controller.systemStatus)
            return new Promise<SystemStatus>((resolve) => {
                answers.push((cpu) =>
                    act(async () => {
                        status.host.cpu.value = cpu
                        resolve(status)
                    })
                )
            }) as unknown as SystemStatus
        }
        return answers
    }

    it('keeps the newer readings when an older answer comes late', async () => {
        const controller = lake('member', { lanReachable: true })
        const answers = heldReads(controller)
        await renderSystem(controller, { refreshEveryMs: 20 })
        await waitFor(() => expect(answers.length).toBeGreaterThan(1))

        await answers[1]?.(20)
        await answers[0]?.(10)

        expect(screen.getByLabelText('CPU: 20%')).toBeTruthy()
    })

    it('shows an answer that takes longer than the refresh interval', async () => {
        const controller = lake('member', { lanReachable: true })
        const answers = heldReads(controller)
        await renderSystem(controller, { refreshEveryMs: 20 })
        await waitFor(() => expect(answers.length).toBeGreaterThan(1))

        await answers[0]?.(10)

        expect(screen.getByLabelText('CPU: 10%')).toBeTruthy()
    })
})
