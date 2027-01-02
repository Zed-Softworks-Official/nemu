import { ControllerProvider, useController } from '@nemu/controller'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import type {
    CapabilityCurrentState,
    HistoryQuery,
    HistoryQueryRead,
    HistoryQueryResult,
    HomeMeterDesignation,
} from '@nemu/protocol'
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from '@testing-library/react-native'
import { useEffect } from 'react'

import { EnergySummaryView } from '~/components/energy-summary'
import { HomeControlProvider } from '~/components/home-control'

const POWER_ID = '2b7e1c4a-8f3d-4a6b-9c1e-5d8a7b6c4e32'
const IMPORTED_ID = '6f1d7c6a-6a2e-4d0a-9c3e-3d6c1b9a4e21'
const EXPORTED_ID = '8a4c2e10-1b2c-4d3e-9f01-223344556677'

const METER: HomeMeterDesignation = {
    id: '11111111-2222-4333-8444-555555555555',
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    effectiveUntil: null,
    powerCapabilityId: POWER_ID,
    importedEnergyCapabilityId: IMPORTED_ID,
    exportedEnergyCapabilityId: EXPORTED_ID,
    protocol: 'zigbee',
    deviceExternalId: 'meter-ext',
    componentPath: [],
    physicalScopeKind: 'device',
    physicalScopeComponentId: '',
}

type Series = HistoryQueryResult['series'][number]
type Point = Series['points'][number]

function point(value: number, covered = true): Point {
    return {
        start: '2026-11-22T00:00:00.000Z',
        end: '2026-11-22T00:15:00.000Z',
        value,
        scale: 0,
        provenance: 'measured',
        coverage: { coveredNs: covered ? 1 : 0, elapsedNs: 1 },
    }
}

function series(
    capabilityId: string,
    points: Point[],
    coverage = { coveredNs: 10, elapsedNs: 10 }
): Series {
    return {
        capabilityId,
        label:
            capabilityId === IMPORTED_ID ? 'importedEnergy' : 'exportedEnergy',
        resolution: 'fifteen_minute',
        sourceResolution: 'fifteen_minute',
        provenance: 'measured',
        coverage,
        recordingSince: '2026-01-01T00:00:00.000Z',
        availableSince: '2026-01-01T00:00:00.000Z',
        meterEpochBoundaries: [],
        designationBoundaries: [],
        gaps: [],
        missing: [],
        points,
    }
}

function answer(seriesList: Series[]): HistoryQueryRead {
    return {
        type: 'historyQueryResult',
        requestId: 'history',
        asOf: '2026-11-22T15:00:00.000Z',
        incomplete: false,
        series: seriesList,
        reasons: [],
    }
}

function fullDay(query: HistoryQuery): HistoryQueryRead {
    return query.metric === 'importedEnergy'
        ? answer([series(IMPORTED_ID, [point(1200), point(300)])])
        : answer([series(EXPORTED_ID, [point(250)])])
}

function powerReading(watts: number): CapabilityCurrentState {
    return {
        capabilityId: POWER_ID,
        device: { protocol: 'zigbee', externalId: 'meter-ext' },
        physicalScope: { kind: 'device' },
        kind: 'power',
        value: { value: watts, scale: 0 },
        availability: { status: 'available' },
        revision: 1,
    } as unknown as CapabilityCurrentState
}

let reprobe: () => Promise<void>

function CaptureReprobe() {
    const controller = useController()
    useEffect(() => {
        reprobe = controller.reprobe
    }, [controller])
    return null
}

async function renderEnergy(
    controller: FakeController,
    refresh?: { everyMs?: number; now?: () => Date }
) {
    const accessClientKeyStore = fakeAccessClientKeyStore({
        [controller.controllerId]: 'phone-access-client',
    })
    await render(
        <ControllerProvider
            accessClientKeyStore={accessClientKeyStore}
            connectors={fakeControllerConnectors(controller)}
            controllerId={controller.controllerId}
        >
            <CaptureReprobe />
            <HomeControlProvider>
                <EnergySummaryView
                    now={refresh?.now}
                    refreshEveryMs={refresh?.everyMs}
                />
            </HomeControlProvider>
        </ControllerProvider>
    )
}

async function emitPower(controller: FakeController, watts: number) {
    await act(async () => {
        controller.emit({
            type: 'capabilitySnapshot',
            epoch: 'epoch-1',
            revision: 1,
            capabilities: [powerReading(watts)],
        } as never)
    })
}

describe.each([
    { transport: 'LAN', lanReachable: true, banner: 'Home network' },
    { transport: 'Relay', lanReachable: false, banner: 'Relay' },
])('the Energy summary over $transport', ({
    transport,
    lanReachable,
    banner,
}) => {
    function home(options?: {
        homeMeter?: HomeMeterDesignation | null
        history?: (query: HistoryQuery) => HistoryQueryRead
    }) {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: ['phone-access-client'],
            lanReachable,
            homeMeter:
                options?.homeMeter === undefined ? METER : options.homeMeter,
        })
        controller.history = options?.history ?? fullDay
        return controller
    }

    it('says when no Home meter is set, in words true for every role', async () => {
        await renderEnergy(home({ homeMeter: null }))
        await screen.findByText(banner)

        await screen.findByText('No Home meter is set')
        expect(
            screen.getByText('An Owner can set one on the dashboard.')
        ).toBeTruthy()
        expect(screen.queryByText(/kWh/)).toBeNull()
    })

    it('shows current Home power from the Home meter', async () => {
        const controller = home()
        await renderEnergy(controller)
        await screen.findByText(banner)
        await emitPower(controller, 1234)

        const power = await screen.findByLabelText('Current Home power')
        expect(within(power).getByText('1,234 W')).toBeTruthy()
        expect(within(power).getByText('Importing')).toBeTruthy()
    })

    it('shows today’s Imported and Exported energy separately', async () => {
        const controller = home()
        await renderEnergy(controller)

        const imported = await screen.findByLabelText('Imported today')
        const exported = screen.getByLabelText('Exported today')
        expect(within(imported).getByText('1.5 kWh')).toBeTruthy()
        expect(within(exported).getByText('0.25 kWh')).toBeTruthy()
        expect(screen.queryByText(/incomplete/i)).toBeNull()
        expect(
            controller.historyQueries.map(({ query, via }) => [
                query.metric,
                via,
            ])
        ).toEqual(
            expect.arrayContaining([
                ['importedEnergy', transport.toLowerCase()],
                ['exportedEnergy', transport.toLowerCase()],
            ])
        )
    })

    it('flags incomplete History coverage for today', async () => {
        await renderEnergy(
            home({
                history: (query) =>
                    query.metric === 'importedEnergy'
                        ? answer([
                              series(
                                  IMPORTED_ID,
                                  [point(1500), point(0, false)],
                                  { coveredNs: 1, elapsedNs: 2 }
                              ),
                          ])
                        : fullDay(query),
            })
        )

        const imported = await screen.findByLabelText('Imported today')
        expect(within(imported).getByText('1.5 kWh')).toBeTruthy()
        expect(
            within(imported).getByText(
                'Coverage 50%. Missing periods stay unknown.'
            )
        ).toBeTruthy()
        const exported = screen.getByLabelText('Exported today')
        expect(within(exported).queryByText(/Missing periods/)).toBeNull()
    })

    it('never shows missing intervals or History gaps as zero', async () => {
        await renderEnergy(
            home({
                history: (query) =>
                    query.metric === 'importedEnergy'
                        ? answer([
                              series(IMPORTED_ID, [point(0, false)], {
                                  coveredNs: 0,
                                  elapsedNs: 1,
                              }),
                          ])
                        : answer([]),
            })
        )

        const imported = await screen.findByLabelText('Imported today')
        const exported = screen.getByLabelText('Exported today')
        expect(within(imported).getByText('Unknown')).toBeTruthy()
        expect(within(exported).getByText('Unknown')).toBeTruthy()
        expect(screen.queryByText('0 kWh')).toBeNull()
        expect(within(imported).getByText(/Missing periods/)).toBeTruthy()
    })

    it('says when today’s History could not be loaded, without inventing zero', async () => {
        await renderEnergy(
            home({
                history: () => {
                    throw new Error('History store unavailable')
                },
            })
        )

        await screen.findByText('Couldn’t load today’s energy')
        expect(screen.queryByText(/kWh/)).toBeNull()
    })

    it('keeps the last figures, marked stale, when the Controller becomes unreachable', async () => {
        const controller = home()
        await renderEnergy(controller)
        await emitPower(controller, 1234)
        await screen.findByLabelText('Imported today')
        await screen.findByText('1,234 W')

        controller.goOffline()
        await act(() => reprobe())
        await screen.findByText('Can’t reach the Controller')

        const imported = screen.getByLabelText('Imported today')
        expect(within(imported).getByText('1.5 kWh')).toBeTruthy()
        expect(within(imported).getByText('Last known')).toBeTruthy()
        const power = screen.getByLabelText('Current Home power')
        expect(within(power).getByText('1,234 W')).toBeTruthy()
        expect(within(power).getByText('Last known')).toBeTruthy()
    })
})

describe('refreshing today’s energy while the screen is open', () => {
    function home() {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: ['phone-access-client'],
            homeMeter: METER,
        })
        controller.history = fullDay
        return controller
    }
    const importedQueries = (controller: FakeController) =>
        controller.historyQueries.filter(
            ({ query }) => query.metric === 'importedEnergy'
        )

    it('reloads today’s figures on an interval', async () => {
        const controller = home()
        await renderEnergy(controller, { everyMs: 30 })
        await screen.findByLabelText('Imported today')

        await waitFor(() =>
            expect(importedQueries(controller).length).toBeGreaterThan(2)
        )
        expect(screen.getByLabelText('Imported today')).toBeTruthy()
    })

    it('marks today’s figures stale when a refresh fails, and reads them on Try again', async () => {
        const controller = home()
        await renderEnergy(controller, { everyMs: 30 })
        await screen.findByLabelText('Imported today')

        controller.history = () => {
            throw new Error('History store unavailable')
        }
        await screen.findByText('Couldn’t refresh today’s energy')
        const imported = screen.getByLabelText('Imported today')
        expect(within(imported).getByText('1.5 kWh')).toBeTruthy()
        expect(within(imported).getByText('Last known')).toBeTruthy()

        controller.history = fullDay
        await fireEvent.press(screen.getByRole('button', { name: 'Try again' }))
        await waitFor(() =>
            expect(
                screen.queryByText('Couldn’t refresh today’s energy')
            ).toBeNull()
        )
        expect(
            within(screen.getByLabelText('Imported today')).getByText(
                'Measured'
            )
        ).toBeTruthy()
    })

    it('starts a new day when the day rolls over', async () => {
        const controller = home()
        const midnight = new Date(2026, 10, 23, 0, 0, 0, 0)
        const clock = midnight.getTime() - 50
        const startedAt = Date.now()
        await renderEnergy(controller, {
            everyMs: 60 * 60_000,
            now: () => new Date(clock + (Date.now() - startedAt)),
        })
        await screen.findByLabelText('Imported today')

        await waitFor(() =>
            expect(
                importedQueries(controller).some(
                    ({ query }) =>
                        new Date(query.start).getTime() === midnight.getTime()
                )
            ).toBe(true)
        )
    })
})

it('drops yesterday’s figures when the day rolls over while unreachable', async () => {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: ['phone-access-client'],
        homeMeter: METER,
    })
    controller.history = fullDay
    const midnight = new Date(2026, 10, 23, 0, 0, 0, 0)
    const clock = midnight.getTime() - 1_000
    const startedAt = Date.now()
    await renderEnergy(controller, {
        everyMs: 60 * 60_000,
        now: () => new Date(clock + (Date.now() - startedAt)),
    })
    await screen.findByLabelText('Imported today')

    controller.goOffline()
    await act(() => reprobe())
    await screen.findByText('Can’t reach the Controller')
    await waitFor(
        () => expect(screen.queryByLabelText('Imported today')).toBeNull(),
        { timeout: 3_000 }
    )
    expect(screen.getByText('No live reading')).toBeTruthy()
})

it('shows no figures when the Controller was never reached', async () => {
    await renderEnergy(
        new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: ['phone-access-client'],
            lanReachable: false,
            relayReachable: false,
            homeMeter: METER,
        })
    )

    await screen.findByText('Can’t reach the Controller')
    expect(screen.queryByText(/kWh/)).toBeNull()
    expect(screen.queryByText(/No Home meter/)).toBeNull()
    expect(
        screen.getByText('Energy readings appear here once it can be reached.')
    ).toBeTruthy()
})
