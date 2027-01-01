import { FakeController } from '@nemu/controller/testing'
import type {
    CapabilityCurrentState,
    HistoryQuery,
    HistoryQueryRead,
    HomeMeterDesignation,
} from '@nemu/protocol'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Reconnect } from '~/test/reconnect'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { EnergyDashboard } from './energy-dashboard'

const POWER_ID = '00000000-0000-4000-8000-00000000000a'
const IMPORTED_ID = '00000000-0000-4000-8000-00000000000b'
const GARAGE_ID = '00000000-0000-4000-8000-00000000000c'

const METER: HomeMeterDesignation = {
    id: 'meter-1',
    effectiveFrom: '2026-10-19T01:00:00.000Z',
    effectiveUntil: null,
    powerCapabilityId: POWER_ID,
    importedEnergyCapabilityId: IMPORTED_ID,
    exportedEnergyCapabilityId: null,
    protocol: 'matter',
    deviceExternalId: 'meter-a',
    componentPath: [],
    physicalScopeKind: 'device',
    physicalScopeComponentId: '',
}

function reading(
    capabilityId: string,
    kind: 'power' | 'importedEnergy',
    externalId: string,
    value: number
): CapabilityCurrentState {
    return {
        capabilityId,
        device: { protocol: 'matter', externalId },
        physicalScope: { kind: 'device' },
        kind,
        value: { value, scale: 0 },
        availability: { status: 'available' },
        revision: 1,
    } as unknown as CapabilityCurrentState
}

async function emitReadings(controller: FakeController) {
    await act(async () => {
        controller.emit({
            type: 'capabilitySnapshot',
            epoch: 'epoch-1',
            revision: 1,
            capabilities: [
                reading(POWER_ID, 'power', 'meter-a', 1234),
                reading(IMPORTED_ID, 'importedEnergy', 'meter-a', 90_000),
                reading(GARAGE_ID, 'power', 'garage', 40),
            ],
        } as never)
    })
}

function recorded(query: HistoryQuery): HistoryQueryRead {
    const covered = { coveredNs: 1, elapsedNs: 1 }
    return {
        type: 'historyQueryResult',
        requestId: 'history-1',
        asOf: query.end,
        incomplete: false,
        reasons: [],
        series: [
            {
                capabilityId: query.metric === 'power' ? POWER_ID : IMPORTED_ID,
                label: query.metric === 'power' ? 'power' : 'Imported energy',
                resolution: query.resolution,
                sourceResolution: query.resolution,
                provenance: 'measured',
                coverage: covered,
                recordingSince: METER.effectiveFrom,
                availableSince: METER.effectiveFrom,
                meterEpochBoundaries: [],
                designationBoundaries: [],
                gaps: [],
                missing: [],
                points: [
                    {
                        start: query.start,
                        end: query.end,
                        value: query.metric === 'exportedEnergy' ? 250 : 1500,
                        scale: 0,
                        provenance: 'measured',
                        coverage: covered,
                    },
                ],
            },
        ],
    } as unknown as HistoryQueryRead
}

function figure(label: string): HTMLElement {
    const container = screen.getByText(label).parentElement
    if (!container) throw new Error(`No figure labelled ${label}`)
    return container
}

function home(
    options: Partial<ConstructorParameters<typeof FakeController>[0]> = {}
) {
    return new FakeController({
        controllerId: 'lake',
        name: 'Lake House',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        ...options,
    })
}

describe('Energy page', () => {
    it('keeps the page title while it loads', async () => {
        const { container } = renderWithController(<EnergyDashboard />, home())

        expect(
            screen.getByRole('heading', { name: 'Energy' })
        ).toBeInTheDocument()
        expect(
            container.querySelector('[data-slot="skeleton"]')
        ).toBeInTheDocument()
        expect(
            await screen.findByText('No Home meter is set')
        ).toBeInTheDocument()
    })

    it('warns when the Controller can’t be reached', async () => {
        renderWithController(
            <EnergyDashboard />,
            home({ lanReachable: false, relayReachable: false })
        )

        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Try again' })
        ).toBeInTheDocument()
    })

    it('stops showing a loading chart once History fails', async () => {
        const controller = home({
            homeMeter: {
                id: 'meter-1',
                effectiveFrom: '2026-10-19T01:00:00.000Z',
                effectiveUntil: null,
                powerCapabilityId: 'power-1',
                importedEnergyCapabilityId: null,
                exportedEnergyCapabilityId: null,
                protocol: 'matter',
                deviceExternalId: 'meter-a',
                componentPath: [],
                physicalScopeKind: 'device',
                physicalScopeComponentId: '',
            },
        })
        const { container } = renderWithController(
            <EnergyDashboard />,
            controller
        )

        expect(
            await screen.findByText('Couldn’t load History')
        ).toBeInTheDocument()
        expect(container.querySelector('[data-slot="skeleton"]')).toBeNull()
    })

    it('still says so when only today’s energy fails to load', async () => {
        const controller = home({
            homeMeter: {
                id: 'meter-1',
                effectiveFrom: '2026-10-19T01:00:00.000Z',
                effectiveUntil: null,
                powerCapabilityId: 'power-1',
                importedEnergyCapabilityId: 'energy-1',
                exportedEnergyCapabilityId: null,
                protocol: 'matter',
                deviceExternalId: 'meter-a',
                componentPath: [],
                physicalScopeKind: 'device',
                physicalScopeComponentId: '',
            },
        })
        controller.history = (query) => {
            if (query.metric !== 'power') throw new Error('No History today.')
            return {
                type: 'historyQueryResult',
                requestId: 'history-1',
                asOf: query.end,
                incomplete: false,
                series: [],
                reasons: [],
            }
        }
        renderWithController(<EnergyDashboard />, controller)

        expect(
            await screen.findByText('No History in this range')
        ).toBeInTheDocument()
        expect(
            screen.getByText('Couldn’t load today’s energy')
        ).toBeInTheDocument()
        expect(screen.queryByText('Couldn’t load History')).toBeNull()
    })

    it('keeps the last known Home figures and says so while the Controller can’t be reached', async () => {
        const controller = home({ homeMeter: METER })
        controller.history = recorded
        renderWithController(
            <>
                <Reconnect />
                <EnergyDashboard />
            </>,
            controller
        )
        expect(await screen.findByText('1.5 kWh')).toBeInTheDocument()
        await emitReadings(controller)
        expect(
            within(figure('Current Home power')).getByText('1,234 W')
        ).toBeInTheDocument()
        expect(
            within(figure('Current Home power')).getByText('Importing')
        ).toBeInTheDocument()
        await screen.findByText(/^Recording since/)

        controller.goOffline()
        fireEvent.click(screen.getByRole('button', { name: /^Reconnect/ }))
        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeInTheDocument()

        for (const [label, value] of [
            ['Current Home power', '1,234 W'],
            ['Imported today', '1.5 kWh'],
        ] as const) {
            expect(within(figure(label)).getByText(value)).toHaveClass(
                'text-muted-foreground'
            )
            expect(
                within(figure(label)).getByText('Last known')
            ).toBeInTheDocument()
        }
        expect(screen.getByText(/^Recording since/)).toBeInTheDocument()
        expect(screen.queryByText('Couldn’t load History')).toBeNull()
        expect(screen.getByRole('button', { name: '7 days' })).toBeDisabled()
    })

    it('reads today’s energy again when the Controller comes back', async () => {
        const controller = home({ homeMeter: METER })
        controller.history = recorded
        renderWithController(
            <>
                <Reconnect />
                <EnergyDashboard />
            </>,
            controller
        )
        await screen.findByText('1.5 kWh')
        controller.goOffline()
        fireEvent.click(screen.getByRole('button', { name: /^Reconnect/ }))
        await screen.findByText('Can’t reach the Controller')
        const queries = controller.historyQueries.length

        controller.lanReachable = true
        fireEvent.click(screen.getByRole('button', { name: /^Reconnect/ }))

        expect(
            await screen.findByText(/^Measured · Coverage 100%$/)
        ).toBeTruthy()
        expect(screen.queryByText('Last known')).toBeNull()
        expect(controller.historyQueries.length).toBeGreaterThan(queries)
    })

    function withMeterChanges(controller: FakeController) {
        const saved: unknown[] = []
        const create = controller.createTransport.bind(controller)
        controller.createTransport = (mode, accessClientId) => {
            const transport = create(mode, accessClientId)
            transport.designateHomeMeter = async (selection?: unknown) => {
                saved.push(selection)
                controller.homeMeter = {
                    ...METER,
                    id: 'meter-2',
                    powerCapabilityId: GARAGE_ID,
                    importedEnergyCapabilityId: null,
                    deviceExternalId: 'garage',
                }
                return controller.homeMeter
            }
            return transport
        }
        return saved
    }

    it('lets an Owner change the Home meter, saying what happens to History', async () => {
        const controller = home({ homeMeter: METER, role: 'owner' })
        controller.history = recorded
        const saved = withMeterChanges(controller)
        renderWithController(<EnergyDashboard />, controller)
        await screen.findByText('1.5 kWh')
        await emitReadings(controller)
        expect(screen.getByText(/^meter-a measures this Home/)).toBeTruthy()

        fireEvent.click(
            await screen.findByRole('button', { name: 'Change Home meter' })
        )
        expect(
            screen.getByText(/Earlier History keeps the meter it was recorded/)
        ).toBeInTheDocument()
        const save = screen.getByRole('button', { name: 'Save Home meter' })
        expect(save).toBeDisabled()
        fireEvent.click(screen.getByRole('checkbox', { name: 'Power' }))
        expect(save).toBeEnabled()
        fireEvent.click(save)

        expect(
            await screen.findByText(/^garage measures this Home/)
        ).toBeInTheDocument()
        expect(saved).toEqual([
            {
                powerCapabilityId: null,
                importedEnergyCapabilityId: IMPORTED_ID,
                exportedEnergyCapabilityId: null,
            },
        ])
    })

    it('offers a Member no Home meter change', async () => {
        const controller = home({ homeMeter: METER, role: 'member' })
        controller.history = recorded
        renderWithController(<EnergyDashboard />, controller)
        await screen.findByText('1.5 kWh')

        expect(screen.getByText(/An Owner can change it\.$/)).toBeTruthy()
        expect(
            screen.queryByRole('button', { name: 'Change Home meter' })
        ).toBeNull()
    })
})
