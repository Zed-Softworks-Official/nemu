import { useController } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import type { SessionRole } from '@nemu/protocol'
import {
    fireEvent,
    render,
    screen,
    waitFor,
} from '@testing-library/react-native'

import { HomeSessionProvider, type MobileHome } from '~/components/home-session'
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
    }: { clock?: { now: Date }; refreshEveryMs?: number } = {}
) {
    const { services } = await pairedServices(controller)
    await render(
        <HomeSessionProvider homes={[LAKE]} services={services}>
            <SystemStatusView
                now={() => clock.now}
                refreshEveryMs={refreshEveryMs}
            />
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
        expect(screen.getByLabelText('RAM: 2.0 GB of 8.0 GB')).toBeTruthy()
        expect(screen.getByLabelText('Disk: 8.0 GB of 32.0 GB')).toBeTruthy()
        expect(screen.getByLabelText('Disk free: 24.0 GB')).toBeTruthy()
        expect(screen.getByLabelText('Database: 256.0 MB')).toBeTruthy()
        expect(
            screen.getByLabelText('History: 128.0 MB of 2.0 GB')
        ).toBeTruthy()
        expect(screen.getByLabelText('Free-space floor: 8.0 GB')).toBeTruthy()
        expect(screen.getByLabelText('Platform version: 0.3.0')).toBeTruthy()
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

    it('leaves the clock out for a Controller that predates Trustworthy time', async () => {
        const controller = lake('member', { lanReachable: true })
        delete controller.systemStatus.trustworthyTime
        await renderSystem(controller)

        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()
        expect(screen.queryByText('Clock')).toBeNull()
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
        controller.systemStatus.services[1] = {
            service: 'postgresql',
            status: 'down',
            level: 'critical',
            since: '2026-11-30T12:03:00Z',
        }
        await renderSystem(controller)

        expect(
            await screen.findByLabelText('CPU temperature: 81 °C, critical')
        ).toBeTruthy()
        expect(
            screen.getByLabelText('RAM: 7.0 GB of 8.0 GB, warning')
        ).toBeTruthy()
        expect(
            screen.getByLabelText('PostgreSQL: Down for 2 min, critical')
        ).toBeTruthy()
        expect(tone('CPU temperature')).toContain('text-destructive')
        expect(tone('RAM')).toContain('text-warning')
        expect(tone('PostgreSQL')).toContain('text-destructive')
        expect(tone('CPU')).toContain('text-foreground')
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
            await screen.findByLabelText('CPU temperature: Unavailable')
        ).toBeTruthy()
        expect(tone('CPU temperature')).toContain('text-muted-foreground')
        expect(screen.queryByText(/^0 °C$/)).toBeNull()
    })

    it('shows a service it does not know under its own name', async () => {
        const controller = lake('member', { lanReachable: true })
        controller.systemStatus.services.push({
            service: 'convexLink',
            status: 'degraded',
            level: 'warning',
            since: '2026-11-30T11:05:00Z',
        })
        controller.systemStatus.services.push({
            service: 'threadBorderRouter',
            status: 'up',
            level: 'ok',
            since: '2026-11-30T12:05:00Z',
        })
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
    })

    it('reads once per refresh interval on its own clock', async () => {
        const controller = lake('member', { lanReachable: true })
        const { services } = await pairedServices(controller)
        await render(
            <HomeSessionProvider homes={[LAKE]} services={services}>
                <SystemStatusView />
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
                <SystemStatusView active={false} refreshEveryMs={20} />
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

        expect(await screen.findByText('Controller unreachable')).toBeTruthy()
        expect(
            screen.getByText('This phone reaches the Home network.')
        ).toBeTruthy()
        expect(screen.getByText('This phone reaches the Relay.')).toBeTruthy()
        expect(screen.getByText('Last updated 3 min ago')).toBeTruthy()
        expect(screen.getByLabelText('CPU: 12.5%, last known')).toBeTruthy()
        expect(tone('CPU')).toContain('text-muted-foreground')
        expect(screen.queryByLabelText('CPU: 12.5%')).toBeNull()
    })

    it('keeps the age of the last readings current', async () => {
        const controller = lake('member', { lanReachable: true })
        const clock = { now: READ_AT }
        await renderSystem(controller, { clock, refreshEveryMs: 20 })
        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()
        controller.goOffline()
        await fireEvent.press(screen.getByText('Reprobe'))
        expect(await screen.findByText('Controller unreachable')).toBeTruthy()

        clock.now = new Date('2026-11-30T12:10:00Z')

        expect(await screen.findByText('Last updated 5 min ago')).toBeTruthy()
    })

    it('says when this phone reaches neither network', async () => {
        const controller = lake('member', {
            lanReachable: false,
            relayReachable: false,
        })
        controller.clientNetwork.homeNetwork = false
        controller.clientNetwork.relay = false
        await renderSystem(controller)

        expect(await screen.findByText('Controller unreachable')).toBeTruthy()
        expect(
            screen.getByText('This phone is not on the Home network.')
        ).toBeTruthy()
        expect(
            screen.getByText('This phone cannot reach the Relay.')
        ).toBeTruthy()
        expect(screen.queryByLabelText(/^CPU:/)).toBeNull()
        expect(controller.systemStatusRequests).toEqual([])
    })

    it("says when this phone can't tell whether it is on the Home network", async () => {
        const controller = lake('member', {
            lanReachable: false,
            relayReachable: false,
        })
        controller.clientNetwork.homeNetworkSignal = false
        await renderSystem(controller)

        expect(await screen.findByText('Controller unreachable')).toBeTruthy()
        expect(
            screen.getByText(
                'This phone can’t tell whether it is on the Home network.'
            )
        ).toBeTruthy()
        expect(screen.getByText('This phone reaches the Relay.')).toBeTruthy()
    })

    it('goes live again once the Controller answers', async () => {
        const controller = lake('member', { lanReachable: true })
        await renderSystem(controller)
        expect(await screen.findByLabelText('CPU: 12.5%')).toBeTruthy()
        controller.goOffline()
        await fireEvent.press(screen.getByText('Reprobe'))
        expect(await screen.findByText('Controller unreachable')).toBeTruthy()

        controller.lanReachable = true
        await fireEvent.press(screen.getByText('Reprobe'))

        await waitFor(() =>
            expect(screen.queryByText('Controller unreachable')).toBeNull()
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
})
