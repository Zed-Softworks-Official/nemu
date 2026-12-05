import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
    ApiError,
    AUTOMATION_ERROR_CODES,
    type AutomationInput,
    type Device,
    type DeviceEvent,
} from '@nemu/protocol'
import { ControllerConnection } from './connection.ts'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'

const LAMP = '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a01'
const PLUG = '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a02'

const devices: Device[] = [
    {
        id: LAMP,
        name: 'Porch lamp',
        type: 'light',
        protocol: 'zigbee',
        externalId: 'lamp-ext',
        online: true,
        state: { state: 'OFF' },
    },
    {
        id: PLUG,
        name: 'Heater plug',
        type: 'switch',
        protocol: 'zigbee',
        externalId: 'plug-ext',
        online: true,
        state: { state: 'ON' },
    },
]

const connections: ControllerConnection[] = []

afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
})

function home(role: 'owner' | 'member' = 'owner') {
    return new FakeController({
        controllerId: 'home-a',
        acceptedAccessClients: ['client-a'],
        devices: structuredClone(devices),
        role,
    })
}

async function connected(via: 'lan' | 'relay', controller: FakeController) {
    controller.lanReachable = via === 'lan'
    const connection = new ControllerConnection({
        controllerId: controller.controllerId,
        reprobeIntervalMs: 60_000,
        accessClientKeyStore: fakeAccessClientKeyStore({
            [controller.controllerId]: 'client-a',
        }),
        connectors: fakeControllerConnectors(controller),
    })
    connections.push(connection)
    await connection.start()
    assert.equal(connection.getStatus().mode, via)
    return connection
}

function porchAtSeven(
    overrides: Partial<AutomationInput> = {}
): AutomationInput {
    return {
        name: 'Porch at seven',
        enabled: true,
        triggers: [{ kind: 'time', time: '07:00', weekdays: ['mon', 'tue'] }],
        conditions: [],
        actions: [{ deviceId: LAMP, payload: { state: 'ON' } }],
        ...overrides,
    }
}

function refusedWith(code: string) {
    return (error: unknown) => error instanceof ApiError && error.code === code
}

function events(connection: ControllerConnection): DeviceEvent[] {
    const seen: DeviceEvent[] = []
    connection.subscribeEvents((event) => seen.push(event))
    return seen
}

/** A Home with its timezone set, so Time triggers can be saved. */
async function withTimezone(via: 'lan' | 'relay', role: 'owner' | 'member') {
    const controller = home(role)
    controller.automations.timezone = 'Europe/London'
    return { controller, connection: await connected(via, controller) }
}

for (const via of ['lan', 'relay'] as const) {
    describe(`Automations over ${via} (NEM-412)`, () => {
        it('creates, reads, lists, edits, disables and deletes one, with pushes', async () => {
            const { connection } = await withTimezone(via, 'member')
            const seen = events(connection)

            const created = await connection.createAutomation(porchAtSeven())
            assert.equal(created.name, 'Porch at seven')
            assert.equal(created.actions[0]?.deviceName, 'Porch lamp')
            assert.ok(created.triggers[0]?.id)
            assert.ok(created.createdBy)
            assert.deepEqual(
                await connection.getAutomation(created.id),
                created
            )

            const [summary] = await connection.listAutomations()
            assert.equal(summary?.id, created.id)
            assert.deepEqual(summary?.triggerKinds, ['time'])
            assert.equal(summary?.lastRun, null)

            const edited = await connection.updateAutomation(
                created.id,
                porchAtSeven({ name: 'Porch at eight' })
            )
            assert.equal(edited.name, 'Porch at eight')
            assert.equal(edited.createdAt, created.createdAt)
            assert.ok(edited.lastEditedBy)

            const disabled = await connection.setAutomationEnabled(
                created.id,
                false
            )
            assert.equal(disabled.enabled, false)

            await connection.deleteAutomation(created.id)
            assert.deepEqual(await connection.listAutomations(), [])
            await assert.rejects(
                connection.getAutomation(created.id),
                refusedWith('automation_not_found')
            )

            assert.deepEqual(
                seen.flatMap((event) =>
                    event.type === 'automationChanged' ? [event.change] : []
                ),
                ['created', 'updated', 'updated', 'deleted']
            )
        })

        it('refuses a 201st Automation and a Device that does not exist', async () => {
            const { controller, connection } = await withTimezone(via, 'owner')
            await assert.rejects(
                connection.createAutomation(
                    porchAtSeven({
                        actions: [
                            {
                                deviceId:
                                    '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a09',
                                payload: { state: 'ON' },
                            },
                        ],
                    })
                ),
                refusedWith('device_not_found')
            )
            for (let i = 0; i < 200; i++) {
                await connection.createAutomation(porchAtSeven())
            }
            await assert.rejects(
                connection.createAutomation(porchAtSeven()),
                refusedWith('too_many_automations')
            )
            assert.equal(controller.automations.list().length, 200)
        })

        it('needs the Home timezone for Time triggers and the Home location for sun events', async () => {
            const controller = home('owner')
            const connection = await connected(via, controller)
            await assert.rejects(
                connection.createAutomation(porchAtSeven()),
                refusedWith('home_timezone_required')
            )
            await connection.setHomeTimezone('Europe/London')
            const atSunset = porchAtSeven({
                triggers: [
                    { kind: 'sun', event: 'sunset', offsetMinutes: -15 },
                ],
            })
            await assert.rejects(
                connection.createAutomation(atSunset),
                refusedWith('home_location_required')
            )
            await connection.setHomeLocation({ latitude: 51.5, longitude: 0 })
            assert.ok(await connection.createAutomation(atSunset))
        })

        it('refuses to turn on an Automation whose only one-off has passed (story 14)', async () => {
            const { connection } = await withTimezone(via, 'owner')
            const passed = porchAtSeven({
                triggers: [
                    { kind: 'oneOff', date: '2020-01-01', time: '07:00' },
                ],
            })
            await assert.rejects(
                connection.createAutomation(passed),
                refusedWith(AUTOMATION_ERROR_CODES.oneOffPassed)
            )
            const kept = await connection.createAutomation({
                ...passed,
                enabled: false,
            })
            await assert.rejects(
                connection.setAutomationEnabled(kept.id, true),
                refusedWith(AUTOMATION_ERROR_CODES.oneOffPassed)
            )
            assert.ok(
                await connection.createAutomation(
                    porchAtSeven({
                        triggers: [
                            {
                                kind: 'oneOff',
                                date: '2999-01-01',
                                time: '07:00',
                            },
                        ],
                    })
                )
            )
        })

        it('runs one now, sends its Commands, and pages its runs', async () => {
            const { controller, connection } = await withTimezone(via, 'member')
            const seen = events(connection)
            const automation = await connection.createAutomation(
                porchAtSeven({
                    actions: [
                        { deviceId: LAMP, payload: { state: 'ON' } },
                        { deviceId: PLUG, payload: { state: 'OFF' } },
                    ],
                })
            )
            controller.automations.actionOutcome = (action) =>
                action.deviceId === PLUG
                    ? { outcome: 'failed', errorCode: 'dispatch_expired' }
                    : { outcome: 'confirmed', errorCode: null }

            const run = await connection.runAutomationNow(automation.id)
            assert.equal(run.startedBy.kind, 'runNow')
            assert.equal(run.result, 'onTime')
            assert.deepEqual(controller.automations.commands, [
                {
                    deviceId: LAMP,
                    payload: { state: 'ON' },
                    commandId: `automation:${automation.id}:${run.id}:0`,
                },
                {
                    deviceId: PLUG,
                    payload: { state: 'OFF' },
                    commandId: `automation:${automation.id}:${run.id}:1`,
                },
            ])
            assert.ok(
                seen.some(
                    (event) =>
                        event.type === 'automationRunFinished' &&
                        event.runId === run.id
                )
            )

            for (let i = 0; i < 11; i++) {
                await connection.runAutomationNow(automation.id)
            }
            const first = await connection.listAutomationRuns(automation.id)
            assert.equal(first.runs.length, 10)
            assert.ok(first.nextCursor)
            const older = await connection.listAutomationRuns(automation.id, {
                cursor: first.nextCursor ?? undefined,
            })
            assert.equal(older.runs.length, 2)
            assert.equal(older.nextCursor, null)
            const oldest = older.runs.at(-1)
            assert.equal(oldest?.id, run.id)
            assert.equal(oldest?.outcome, 'partlyFailed')
            assert.deepEqual(
                oldest?.actions.map(({ outcome, errorCode }) => ({
                    outcome,
                    errorCode,
                })),
                [
                    { outcome: 'confirmed', errorCode: null },
                    { outcome: 'failed', errorCode: 'dispatch_expired' },
                ]
            )
            const [summary] = await connection.listAutomations()
            assert.equal(summary?.lastRun?.outcome, 'partlyFailed')
        })

        it('summarises what needs attention, with paused schedules for Owners only', async () => {
            for (const role of ['owner', 'member'] as const) {
                const { controller, connection } = await withTimezone(via, role)
                const automation = await connection.createAutomation(
                    porchAtSeven()
                )
                controller.automations.actionOutcome = () => ({
                    outcome: 'failed',
                    errorCode: 'unavailable',
                })
                const run = await connection.runAutomationNow(automation.id)
                controller.automations.schedulesPaused = {
                    since: '2026-12-04T06:00:00Z',
                }

                const { items, timezone } =
                    await connection.getAutomationAttention()
                assert.equal(timezone, 'Europe/London')
                assert.deepEqual(
                    items.map((item) => item.kind),
                    role === 'owner'
                        ? ['schedulesPaused', 'runFailed']
                        : ['runFailed'],
                    role
                )
                const failed = items.find((item) => item.kind === 'runFailed')
                assert.equal(
                    failed?.kind === 'runFailed' ? failed.runId : null,
                    run.id
                )
                connection.stop()
            }
        })

        it('shows paused schedules only while an enabled Automation reads the clock (NEM-451)', async () => {
            const { controller, connection } = await withTimezone(via, 'owner')
            controller.automations.schedulesPaused = { since: null }
            const kinds = async () =>
                (await connection.getAutomationAttention()).items.map(
                    (item) => item.kind
                )
            const follows = await connection.createAutomation(
                porchAtSeven({
                    name: 'Lamp follows',
                    triggers: [
                        {
                            kind: 'state',
                            deviceId: LAMP,
                            field: 'state',
                            match: { kind: 'equals', value: 'ON' },
                        },
                    ],
                })
            )
            assert.deepEqual(await kinds(), [])

            const morning = await connection.createAutomation(
                porchAtSeven({ enabled: false })
            )
            assert.deepEqual(await kinds(), [])
            await connection.setAutomationEnabled(morning.id, true)
            assert.deepEqual(await kinds(), ['schedulesPaused'])
            await connection.setAutomationEnabled(morning.id, false)

            await connection.updateAutomation(follows.id, {
                ...porchAtSeven({ name: 'Lamp follows' }),
                triggers: follows.triggers,
                conditions: [{ kind: 'weekdays', weekdays: ['sat'] }],
            })
            assert.deepEqual(await kinds(), ['schedulesPaused'])
        })

        it('lists runs newest first, and runs at the same time by Automation name (NEM-451)', async () => {
            const { controller, connection } = await withTimezone(via, 'member')
            controller.automations.actionOutcome = () => ({
                outcome: 'failed',
                errorCode: 'unavailable',
            })
            const at = '2026-12-04T07:00:00.000Z'
            const later = '2026-12-04T07:01:00.000Z'
            for (const [name, finishedAt] of [
                ['Delta', at],
                ['bravo', at],
                ['Zulu', later],
                ['alpha', at],
                ['Charlie', at],
            ] as const) {
                const automation = await connection.createAutomation(
                    porchAtSeven({ name })
                )
                const run = await connection.runAutomationNow(automation.id)
                controller.automations.recordRun({
                    ...run,
                    id: crypto.randomUUID(),
                    dueAt: finishedAt,
                    ranAt: finishedAt,
                    finishedAt,
                    outcome: 'failed',
                })
            }

            const { items } = await connection.getAutomationAttention()
            assert.deepEqual(
                items.map((item) =>
                    'automationName' in item ? item.automationName : null
                ),
                ['Zulu', 'alpha', 'bravo', 'Charlie', 'Delta']
            )
        })

        it('lets an Owner set the Home timezone, from the next local midnight once set', async () => {
            const controller = home('owner')
            const connection = await connected(via, controller)
            assert.deepEqual(await connection.getHomeTimezone(), {
                timezone: null,
                next: null,
            })
            assert.deepEqual(
                await connection.setHomeTimezone('Europe/London'),
                {
                    timezone: 'Europe/London',
                    next: null,
                }
            )
            const changed = await connection.setHomeTimezone('America/New_York')
            assert.equal(changed.timezone, 'Europe/London')
            assert.equal(changed.next?.timezone, 'America/New_York')
            assert.deepEqual(await connection.getHomeTimezone(), changed)
            await assert.rejects(
                connection.setHomeTimezone('Mars/Olympus_Mons'),
                refusedWith('invalid_timezone')
            )
        })

        it('lets an Owner set the Home location, rounded, and clear it', async () => {
            const controller = home('owner')
            controller.automations.timezone = 'Europe/London'
            const connection = await connected(via, controller)
            const seen = events(connection)
            assert.equal(await connection.getHomeLocation(), null)
            assert.deepEqual(
                await connection.setHomeLocation({
                    latitude: 51.50735,
                    longitude: -0.12776,
                }),
                { latitude: 51.51, longitude: -0.13 }
            )
            const atSunset = await connection.createAutomation(
                porchAtSeven({
                    triggers: [
                        { kind: 'sun', event: 'sunset', offsetMinutes: 0 },
                    ],
                })
            )

            await connection.clearHomeLocation()
            assert.equal(await connection.getHomeLocation(), null)
            assert.deepEqual(
                (await connection.getAutomation(atSunset.id)).needsAttention,
                { reason: 'homeLocationMissing' }
            )
            const skipped = await connection.runAutomationNow(atSunset.id)
            assert.equal(skipped.result, 'skipped')
            assert.equal(skipped.skipReason, 'homeLocationMissing')
            assert.ok(
                seen.some(
                    (event) =>
                        event.type === 'automationChanged' &&
                        event.automationId === atSunset.id &&
                        event.change === 'updated'
                )
            )
        })

        it('announces each Home timezone and location change, as Core does', async () => {
            const controller = home('owner')
            const connection = await connected(via, controller)
            const seen = events(connection)
            const announced = () =>
                seen.flatMap((event) =>
                    event.type === 'homeTimezoneChanged' ||
                    event.type === 'homeLocationChanged'
                        ? [event.type]
                        : []
                )

            await connection.setHomeTimezone('Europe/London')
            await connection.setHomeLocation({ latitude: 51.5, longitude: 0 })
            await connection.clearHomeLocation()
            assert.deepEqual(announced(), [
                'homeTimezoneChanged',
                'homeLocationChanged',
                'homeLocationChanged',
            ])

            // A write that changes nothing has nothing to announce.
            await connection.setHomeTimezone('Europe/London')
            await connection.clearHomeLocation()
            assert.equal(announced().length, 3)
        })

        it('lets a Member read the Home timezone and location but not change them', async () => {
            const controller = home('member')
            controller.automations.timezone = 'Europe/London'
            controller.automations.location = { latitude: 51.51, longitude: 0 }
            const connection = await connected(via, controller)
            assert.equal(
                (await connection.getHomeTimezone()).timezone,
                'Europe/London'
            )
            assert.deepEqual(await connection.getHomeLocation(), {
                latitude: 51.51,
                longitude: 0,
            })
            for (const write of [
                () => connection.setHomeTimezone('Europe/Paris'),
                () => connection.setHomeLocation({ latitude: 1, longitude: 1 }),
                () => connection.clearHomeLocation(),
            ]) {
                await assert.rejects(write(), refusedWith('owner_required'))
            }
        })

        it('lists what each Device reports and accepts, for any Membership (NEM-416)', async () => {
            const controller = home('member')
            const connection = await connected(via, controller)
            const listed = await connection.listDeviceStateFields()
            assert.deepEqual(
                listed.find((device) => device.deviceId === LAMP)?.fields,
                [
                    {
                        name: 'state',
                        observable: true,
                        settable: true,
                        value: { kind: 'enum', values: ['ON', 'OFF'] },
                    },
                ]
            )

            const contact = [
                {
                    name: 'contact',
                    observable: true,
                    settable: false,
                    value: { kind: 'boolean' as const },
                },
            ]
            controller.automations.stateFields.set(PLUG, contact)
            const scripted = await connection.listDeviceStateFields()
            assert.deepEqual(
                scripted.find((device) => device.deviceId === PLUG)?.fields,
                contact
            )
        })

        it('refuses above or below on a field that is not a number (NEM-437)', async () => {
            const { controller, connection } = await withTimezone(via, 'member')
            controller.automations.stateFields.set(PLUG, [
                {
                    name: 'state',
                    observable: true,
                    settable: true,
                    value: { kind: 'enum', values: ['ON', 'OFF'] },
                },
                {
                    name: 'power',
                    observable: true,
                    settable: false,
                    value: { kind: 'numeric', unit: 'W' },
                },
            ])
            const whenPlug = (field: string): AutomationInput =>
                porchAtSeven({
                    triggers: [
                        {
                            kind: 'state',
                            deviceId: PLUG,
                            field,
                            match: { kind: 'above', threshold: 1000 },
                        },
                    ],
                })
            await assert.rejects(
                connection.createAutomation(whenPlug('state')),
                (error: unknown) =>
                    error instanceof ApiError &&
                    error.code === AUTOMATION_ERROR_CODES.fieldNotNumeric &&
                    error.code === 'field_not_numeric'
            )
            await assert.rejects(
                connection.createAutomation(
                    porchAtSeven({
                        conditions: [
                            {
                                kind: 'state',
                                deviceId: PLUG,
                                field: 'state',
                                match: { kind: 'below', threshold: 1 },
                            },
                        ],
                    })
                ),
                refusedWith('field_not_numeric')
            )
            const saved = await connection.createAutomation(whenPlug('power'))
            assert.equal(saved.triggers[0]?.kind, 'state')
        })

        it('answers unsupported_action from a Controller without Automations', async () => {
            const controller = home('owner')
            controller.features = []
            const connection = await connected(via, controller)
            const requests = [
                () => connection.listDeviceStateFields(),
                () => connection.listAutomations(),
                () => connection.getAutomation(LAMP),
                () => connection.createAutomation(porchAtSeven()),
                () => connection.updateAutomation(LAMP, porchAtSeven()),
                () => connection.deleteAutomation(LAMP),
                () => connection.setAutomationEnabled(LAMP, true),
                () => connection.runAutomationNow(LAMP),
                () => connection.listAutomationRuns(LAMP),
                () => connection.getAutomationAttention(),
                () => connection.getHomeTimezone(),
                () => connection.setHomeTimezone('Europe/London'),
                () => connection.getHomeLocation(),
                () => connection.setHomeLocation({ latitude: 1, longitude: 1 }),
                () => connection.clearHomeLocation(),
            ]
            for (const request of requests) {
                await assert.rejects(
                    request(),
                    refusedWith('unsupported_action')
                )
            }
        })
    })
}

describe('Automations while offline (NEM-412)', () => {
    it('need a Controller connection', async () => {
        const controller = home('owner')
        controller.lanReachable = false
        controller.relayReachable = false
        const connection = new ControllerConnection({
            controllerId: 'home-a',
            reprobeIntervalMs: 60_000,
            accessClientKeyStore: fakeAccessClientKeyStore({
                'home-a': 'client-a',
            }),
            connectors: fakeControllerConnectors(controller),
        })
        connections.push(connection)
        await connection.start()
        await assert.rejects(connection.listAutomations())
        await assert.rejects(connection.setHomeTimezone('Europe/London'))
    })
})
