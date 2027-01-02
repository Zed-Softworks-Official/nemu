import { ControllerProvider, useController } from '@nemu/controller'
import { localTimezone } from '@nemu/controller/home-time-and-place'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import { ApiError, type AutomationInput, type Device } from '@nemu/protocol'
import { Slot } from 'expo-router'
import {
    act,
    fireEvent,
    renderRouter,
    screen,
    waitFor,
    within,
} from 'expo-router/testing-library'
import { Text } from 'react-native'

jest.mock('react-native-drawer-layout', () => {
    const { createContext } = require('react')
    const { View } = require('react-native')
    return {
        Drawer: ({
            children,
            renderDrawerContent,
        }: {
            children: React.ReactNode
            renderDrawerContent: () => React.ReactNode
        }) => (
            <View>
                {renderDrawerContent()}
                {children}
            </View>
        ),
        DrawerProgressContext: createContext(undefined),
        useDrawerProgress: () => ({ value: 0 }),
    }
})
jest.mock('~/components/home-switcher', () => ({
    HomeSwitcher: () => null,
}))

const LAMP_ID = '00000000-0000-4000-8000-00000000000a'
const SENSOR_ID = '00000000-0000-4000-8000-00000000000b'
const STRIP_ID = '00000000-0000-4000-8000-00000000000c'

const LAMP: Device = {
    id: LAMP_ID,
    name: 'Reading Lamp',
    type: 'light',
    protocol: 'zigbee',
    externalId: 'lamp-ext',
    online: true,
    state: { state: 'OFF', brightness: 127 },
}
const SENSOR: Device = {
    id: SENSOR_ID,
    name: 'Hall Sensor',
    type: 'sensor',
    protocol: 'zigbee',
    externalId: 'sensor-ext',
    online: true,
    state: { temperature: 19, contact: true },
}
const STRIP: Device = {
    id: STRIP_ID,
    name: 'Power Strip',
    type: 'switch',
    protocol: 'zigbee',
    externalId: 'strip-ext',
    online: true,
    state: {},
}

const MORNING: AutomationInput = {
    name: 'Morning lights',
    enabled: true,
    triggers: [
        { kind: 'time', time: '07:00', weekdays: ['mon', 'tue', 'wed'] },
        { kind: 'oneOff', date: '2026-12-24', time: '06:30' },
    ],
    conditions: [],
    actions: [{ deviceId: LAMP_ID, payload: { state: 'ON' } }],
}

let reprobe: () => Promise<void>

function CaptureReprobe() {
    reprobe = useController().reprobe
    return null
}

function routes(controller: FakeController) {
    const accessClientKeyStore = fakeAccessClientKeyStore({
        [controller.controllerId]: 'phone-access-client',
    })
    const tabRoot = (title: string) => () => <Text>{title}</Text>
    return {
        _layout: () => (
            <ControllerProvider
                accessClientKeyStore={accessClientKeyStore}
                connectors={fakeControllerConnectors(controller)}
                controllerId={controller.controllerId}
            >
                <CaptureReprobe />
                <Slot />
            </ControllerProvider>
        ),
        '(app)/_layout': require('../app/(app)/_layout'),
        '(app)/(tabs)/_layout': require('../app/(app)/(tabs)/_layout'),
        '(app)/(tabs)/(home,devices,energy)/_layout': require('../app/(app)/(tabs)/(home,devices,energy)/_layout'),
        '(app)/(tabs)/(home)/index': tabRoot('Home tab'),
        '(app)/(tabs)/(devices)/devices': tabRoot('Devices tab'),
        '(app)/(tabs)/(energy)/energy': tabRoot('Energy tab'),
        '(app)/(tabs)/(home,devices,energy)/automations': require('../app/(app)/(tabs)/(home,devices,energy)/automations'),
        '(app)/(tabs)/(home,devices,energy)/home-timezone': require('../app/(app)/(tabs)/(home,devices,energy)/home-timezone'),
        '(app)/(tabs)/(home,devices,energy)/automation/[automationId]': require('../app/(app)/(tabs)/(home,devices,energy)/automation/[automationId]'),
        '(app)/(tabs)/(home,devices,energy)/automation/new': require('../app/(app)/(tabs)/(home,devices,energy)/automation/new'),
    }
}

const behind = { includeHiddenElements: true }

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const press = (name: string | RegExp) =>
    act(async () => {
        fireEvent.press(button(name))
    })
const isDisabled = (name: string | RegExp) =>
    Boolean(button(name).props.accessibilityState?.disabled)
const type = (label: string, value: string) =>
    act(async () => {
        fireEvent.changeText(screen.getByLabelText(label), value)
    })
const card = (label: string) => within(screen.getByLabelText(label))
const options = (cardLabel: string, picker: string) =>
    within(card(cardLabel).getByLabelText(picker))
        .getAllByRole('button')
        .map((option) => option.props.accessibilityLabel)
const pick = (cardLabel: string, picker: string, option: string) =>
    act(async () => {
        fireEvent.press(
            within(card(cardLabel).getByLabelText(picker)).getByRole('button', {
                name: option,
            })
        )
    })
const typeIn = (cardLabel: string, field: string, value: string) =>
    act(async () => {
        fireEvent.changeText(card(cardLabel).getByLabelText(field), value)
    })
const pressIn = (cardLabel: string, name: string) =>
    act(async () => {
        fireEvent.press(card(cardLabel).getByRole('button', { name }))
    })
const problems = () =>
    within(screen.getByLabelText('Before saving'))
        .queryAllByText(/.+/)
        .map((problem) => problem.props.children)

describe.each([
    ['LAN', true],
    ['Relay', false],
] as const)('Automations in the mobile app over %s (NEM-421)', (_label, lanReachable) => {
    function home(features?: string[]): FakeController {
        const controller = new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: ['phone-access-client'],
            lanReachable,
            devices: [
                structuredClone(LAMP),
                structuredClone(SENSOR),
                structuredClone(STRIP),
            ],
            ...(features ? { features } : {}),
        })
        controller.automations.timezone = 'Europe/London'
        return controller
    }

    async function openList(controller: FakeController) {
        const rendered = await renderRouter(routes(controller), {
            initialUrl: '/energy',
        })
        const link = await screen.findByRole('button', {
            name: /^Automations /,
        })
        await act(async () => {
            fireEvent.press(link)
        })
        return rendered
    }

    it('lists each Automation with its triggers, state and last run', async () => {
        const controller = home()
        const morning = controller.automations.create(MORNING)
        controller.automations.create({
            ...MORNING,
            name: 'Away mode',
            enabled: false,
            triggers: [
                {
                    kind: 'state',
                    deviceId: SENSOR_ID,
                    field: 'contact',
                    match: { kind: 'equals', value: false },
                    holdMinutes: 5,
                },
            ],
        })
        controller.automations.runNow(morning.id)
        controller.automations.markNeedsAttention(morning.id, {
            reason: 'deviceRemoved',
            devices: [{ deviceId: LAMP_ID, deviceName: 'Reading Lamp' }],
        })

        const rendered = await openList(controller)

        expect(rendered.getSegments()).toEqual([
            '(app)',
            '(tabs)',
            '(energy)',
            'automations',
        ])
        const first = within(await screen.findByLabelText('Morning lights'))
        expect(
            first.getByText('At 07:00 on Mon, Tue, Wed, and 1 more trigger')
        ).toBeTruthy()
        expect(first.getByText('On')).toBeTruthy()
        expect(
            first.getByText(/^Last run .* Ran on time, succeeded$/)
        ).toBeTruthy()
        expect(
            first.getByText(
                'Needs attention: Reading Lamp was removed. Edit the Automation to fix it.'
            )
        ).toBeTruthy()

        const second = within(screen.getByLabelText('Away mode'))
        expect(
            second.getByText('When Hall Sensor contact is open for 5 minutes')
        ).toBeTruthy()
        expect(second.getByText('Off')).toBeTruthy()
        expect(second.getByText('Never run')).toBeTruthy()
    })

    it("offers an Owner the phone's timezone when the Home has none, saving only when they do (story 49)", async () => {
        const phone = localTimezone()
        const controller = home()
        controller.automations.timezone = null
        controller.role = 'owner'

        await openList(controller)

        const setup = within(await screen.findByLabelText('Set up schedules'))
        expect(setup.getByText('Timezone not set')).toBeTruthy()
        await press('Change timezone')
        expect(
            (await screen.findByLabelText('Home timezone')).props.value
        ).toBe(phone)
        expect(controller.automations.timezone).toBeNull()
        await press('Save timezone')
        await waitFor(() => expect(controller.automations.timezone).toBe(phone))
        await waitFor(() =>
            expect(screen.queryByLabelText('Set up schedules')).toBeNull()
        )
    })

    it('offers a Member no timezone form', async () => {
        const controller = home()
        controller.automations.timezone = null
        controller.role = 'member'

        await openList(controller)

        await screen.findByRole('button', { name: 'New Automation' })
        expect(screen.queryByLabelText('Set up schedules')).toBeNull()
    })

    it('says when the Home is at its Automation limit instead of offering a new one', async () => {
        const controller = home()
        for (let index = 0; index < 200; index++) {
            controller.automations.create({
                ...MORNING,
                name: `Automation ${index}`,
            })
        }

        await openList(controller)

        expect(
            await screen.findByText(
                'This Home has 200 Automations, the most it can have. Delete one to add another.'
            )
        ).toBeTruthy()
        expect(
            screen.queryByRole('button', { name: 'New Automation' })
        ).toBeNull()
    })

    async function openAutomation(controller: FakeController, name: string) {
        const rendered = await openList(controller)
        await act(async () => {
            fireEvent.press(await screen.findByRole('button', { name }))
        })
        await screen.findByRole('button', { name: 'Run now' })
        return rendered
    }

    it('shows what an Automation does and who made and changed it', async () => {
        const controller = withFields(home())
        controller.automations.location = { latitude: 51.51, longitude: -0.13 }
        controller.automations.caller = { accountId: 'a-1', name: 'Ana' }
        const created = controller.automations.create({
            ...MORNING,
            triggers: [
                ...MORNING.triggers,
                { kind: 'sun', event: 'sunset', offsetMinutes: -30 },
            ],
            conditions: [
                {
                    kind: 'timeWindow',
                    start: { kind: 'time', time: '22:00' },
                    end: { kind: 'sun', event: 'sunrise', offsetMinutes: 0 },
                },
                { kind: 'weekdays', weekdays: ['sat', 'sun'] },
                {
                    kind: 'state',
                    deviceId: SENSOR_ID,
                    field: 'temperature',
                    match: { kind: 'below', threshold: 18 },
                },
            ],
            actions: [
                {
                    deviceId: LAMP_ID,
                    payload: { state: 'ON', brightness: 200 },
                },
            ],
        })
        controller.automations.caller = { accountId: 'a-2', name: 'Ben' }
        controller.automations.setEnabled(created.id, true)

        const rendered = await openAutomation(controller, 'Morning lights')

        expect(rendered.getSegments().slice(2)).toEqual([
            '(energy)',
            'automation',
            '[automationId]',
        ])
        const when = within(screen.getByLabelText('When'))
        expect(when.getByText('At 07:00 on Mon, Tue, Wed')).toBeTruthy()
        expect(when.getByText('Once on 2026-12-24 at 06:30')).toBeTruthy()
        expect(when.getByText('30 minutes before sunset')).toBeTruthy()
        const onlyIf = within(screen.getByLabelText('Only if'))
        expect(onlyIf.getByText('Between 22:00 and sunrise')).toBeTruthy()
        expect(onlyIf.getByText('On Sat, Sun')).toBeTruthy()
        expect(
            onlyIf.getByText('Hall Sensor temperature is below 18 °C')
        ).toBeTruthy()
        expect(
            within(screen.getByLabelText('Then')).getByText(
                'Set Reading Lamp on/off to on, brightness to 200'
            )
        ).toBeTruthy()
        expect(screen.getByText('Created by Ana')).toBeTruthy()
        expect(screen.getByText('Last edited by Ben')).toBeTruthy()
        expect(screen.getByText('Times are in Europe/London.')).toBeTruthy()
    })

    it('names no editor when there is none on record', async () => {
        const controller = home()
        controller.automations.caller = { accountId: 'a-1', name: 'Ana' }
        controller.automations.create(MORNING)
        const read = controller.automations.get.bind(controller.automations)
        jest.spyOn(controller.automations, 'get').mockImplementation((id) => ({
            ...read(id),
            lastEditedBy: null,
        }))
        await openAutomation(controller, 'Morning lights')

        expect(screen.getByText('Created by Ana')).toBeTruthy()
        expect(screen.queryByText(/Last edited by/)).toBeNull()
    })

    it('keeps the last known Automations while unreachable, and reads them again on return', async () => {
        const controller = home()
        controller.automations.create(MORNING)
        await openList(controller)
        await screen.findByLabelText('Morning lights')

        controller.goOffline()
        await act(() => reprobe())
        await screen.findByText('Can’t reach the Controller')
        expect(screen.getByLabelText('Morning lights')).toBeTruthy()
        expect(isDisabled('New Automation')).toBe(true)
        expect(
            screen.queryByText('Couldn’t refresh the Automations')
        ).toBeNull()

        controller.automations.create({ ...MORNING, name: 'Away mode' })
        controller.lanReachable = lanReachable
        controller.relayReachable = true
        await act(() => reprobe())
        expect(await screen.findByLabelText('Away mode')).toBeTruthy()
        expect(isDisabled('New Automation')).toBe(false)
        expect(screen.queryByText('Can’t reach the Controller')).toBeNull()
    })

    it('says why there are no Automations when opened while unreachable', async () => {
        const controller = home()
        controller.goOffline()
        await renderRouter(routes(controller), { initialUrl: '/automations' })

        await screen.findByText('Can’t reach the Controller')
        expect(
            screen.getByText(
                'Your Automations appear here once it can be reached.'
            )
        ).toBeTruthy()
    })

    it('keeps a new Automation’s draft when the connection drops', async () => {
        const controller = withFields(home())
        await openNew(controller)
        await type('Name', 'Wake up')

        controller.goOffline()
        await act(() => reprobe())
        await screen.findAllByText('Can’t reach the Controller')
        expect(screen.getByLabelText('Name').props.value).toBe('Wake up')
        expect(isDisabled('Create Automation')).toBe(true)

        controller.lanReachable = lanReachable
        controller.relayReachable = true
        await act(() => reprobe())
        expect(screen.getByLabelText('Name').props.value).toBe('Wake up')
        await pick('Action 1', 'Device', 'Reading Lamp')
        await press('Create Automation')
        await waitFor(() =>
            expect(
                controller.automations.list().map(({ name }) => name)
            ).toEqual(['Wake up'])
        )
    })

    it('reads what the Devices can do again without closing the editor', async () => {
        const controller = withFields(home())
        const read = jest
            .spyOn(controller.automations, 'deviceStateFields')
            .mockImplementation(() => {
                throw new Error('The Controller is busy.')
            })
        await openList(controller)
        await press('New Automation')
        await screen.findByText('Couldn’t load what your Devices can do')

        read.mockRestore()
        await press('Try again')
        expect(await screen.findByLabelText('Action 1')).toBeTruthy()
    })

    it('keeps the draft when reading what the Devices can do fails later', async () => {
        const controller = withFields(home())
        await openNew(controller)
        await type('Name', 'Wake up')

        controller.goOffline()
        await act(() => reprobe())
        await screen.findAllByText('Can’t reach the Controller')
        const read = jest
            .spyOn(controller.automations, 'deviceStateFields')
            .mockImplementation(() => {
                throw new Error('The Controller is busy.')
            })
        controller.lanReachable = lanReachable
        controller.relayReachable = true
        await act(() => reprobe())
        await waitFor(() => expect(read).toHaveBeenCalled())

        expect(screen.getByLabelText('Name').props.value).toBe('Wake up')
        await pick('Action 1', 'Device', 'Reading Lamp')
        expect(isDisabled('Create Automation')).toBe(false)
    })

    it('names a removed Device in the editor until another is chosen', async () => {
        const controller = withFields(home())
        controller.automations.create(MORNING)
        controller.devices = controller.devices.filter(
            (device) => device.id !== LAMP_ID
        )
        await openAutomation(controller, 'Morning lights')
        await press('Edit')

        expect(options('Action 1', 'Device')).toEqual([
            'Power Strip',
            'Reading Lamp (removed)',
        ])
        await pick('Action 1', 'Device', 'Power Strip')
        expect(options('Action 1', 'Device')).toEqual(['Power Strip'])
    })

    it('says a Device that is still in the Home has nothing to set', async () => {
        const controller = withFields(home())
        controller.automations.create(MORNING)
        controller.automations.stateFields.set(LAMP_ID, [])
        await openAutomation(controller, 'Morning lights')
        await press('Edit')

        expect(options('Action 1', 'Device')).toEqual([
            'Power Strip',
            'Reading Lamp (nothing to set)',
        ])
    })

    it('dates a run by when it ran, not when it was due', async () => {
        const controller = home()
        const morning = controller.automations.create(MORNING)
        controller.automations.recordRun({
            id: '00000000-0000-4000-8000-000000000101',
            automationId: morning.id,
            startedBy: {
                kind: 'trigger',
                triggerId: morning.triggers[0]?.id ?? '',
                triggerKind: 'time',
            },
            chainDepth: 0,
            dueAt: '2026-11-12T07:00:00Z',
            ranAt: '2026-11-12T07:09:00Z',
            result: 'late',
            skipReason: null,
            outcome: 'succeeded',
            actions: [],
            finishedAt: '2026-11-12T07:09:00Z',
        })
        await openList(controller)
        const row = within(await screen.findByLabelText('Morning lights'))
        expect(row.getByText(/7:09/)).toBeTruthy()
        await act(async () => {
            fireEvent.press(screen.getByLabelText('Morning lights'))
        })
        const history = within(await screen.findByLabelText('Run history'))
        expect(await history.findByText(/7:09/)).toBeTruthy()
    })

    it('turns an Automation off and on, and follows changes made elsewhere', async () => {
        const controller = home()
        const morning = controller.automations.create(MORNING)
        await openAutomation(controller, 'Morning lights')

        await act(async () => {
            fireEvent(screen.getByLabelText('Enabled'), 'valueChange', false)
        })
        await waitFor(() =>
            expect(controller.automations.get(morning.id).enabled).toBe(false)
        )
        expect(
            within(screen.getByLabelText('Morning lights', behind)).getByText(
                'Off',
                behind
            )
        ).toBeTruthy()

        await act(async () => {
            controller.automations.update(morning.id, {
                ...MORNING,
                name: 'Wake up',
            })
        })
        expect(await screen.findByText('Wake up')).toBeTruthy()
        expect(screen.getByLabelText('Enabled').props.value).toBe(true)
    })

    it('reads the list, the open Automation and its runs again when Core says it missed pushes (NEM-440)', async () => {
        const controller = home()
        const morning = controller.automations.create(MORNING)
        const [trigger] = controller.automations.get(morning.id).triggers
        await openAutomation(controller, 'Morning lights')

        await act(async () => {
            controller.automations.losePushes(() => {
                controller.automations.update(morning.id, {
                    ...MORNING,
                    name: 'Wake up',
                })
                controller.automations.create({ ...MORNING, name: 'Away mode' })
                controller.automations.recordRun({
                    id: '00000000-0000-4000-8000-000000000440',
                    automationId: morning.id,
                    startedBy: {
                        kind: 'trigger',
                        triggerId: trigger?.id ?? '',
                        triggerKind: 'time',
                    },
                    chainDepth: 0,
                    dueAt: '2026-11-12T07:00:00Z',
                    ranAt: null,
                    result: 'skipped',
                    skipReason: 'missed',
                    outcome: null,
                    actions: [],
                    finishedAt: '2026-11-12T07:00:00Z',
                })
            })
        })

        expect(await screen.findByText('Wake up')).toBeTruthy()
        expect(
            await within(screen.getByLabelText('Run history')).findByText(
                'Skipped: it was due more than 15 minutes before the Controller could run it'
            )
        ).toBeTruthy()
        expect(await screen.findByLabelText('Away mode', behind)).toBeTruthy()
    })

    it('keeps the last known Automations when a refresh fails, and reads them on Try again', async () => {
        const controller = home()
        controller.automations.create(MORNING)
        await openList(controller)
        await screen.findByLabelText('Morning lights')

        const read = jest
            .spyOn(controller.automations, 'list')
            .mockImplementation(() => {
                throw new Error('The Controller is busy.')
            })
        await act(async () => {
            controller.automations.create({ ...MORNING, name: 'Away mode' })
        })
        expect(
            await screen.findByText('Couldn’t refresh the Automations')
        ).toBeTruthy()
        expect(screen.getByLabelText('Morning lights')).toBeTruthy()

        read.mockRestore()
        await press('Try again')
        expect(await screen.findByLabelText('Away mode')).toBeTruthy()
        expect(
            screen.queryByText('Couldn’t refresh the Automations')
        ).toBeNull()
    })

    it('keeps the open Automation with its controls off when a refresh fails', async () => {
        const controller = home()
        const morning = controller.automations.create(MORNING)
        await openAutomation(controller, 'Morning lights')

        const read = jest
            .spyOn(controller.automations, 'get')
            .mockImplementation(() => {
                throw new Error('The Controller is busy.')
            })
        await act(async () => {
            controller.automations.losePushes(() => undefined)
        })
        expect(
            await screen.findByText('Couldn’t refresh this Automation')
        ).toBeTruthy()
        expect(screen.getByText('At 07:00 on Mon, Tue, Wed')).toBeTruthy()
        expect(isDisabled('Run now')).toBe(true)

        read.mockRestore()
        await press('Try again')
        await waitFor(() => expect(isDisabled('Run now')).toBe(false))
        expect(controller.automations.get(morning.id).enabled).toBe(true)
    })

    it('runs an Automation now and lists each action’s Command outcome', async () => {
        const controller = home()
        const morning = controller.automations.create({
            ...MORNING,
            actions: [
                { deviceId: LAMP_ID, payload: { state: 'ON' } },
                { deviceId: STRIP_ID, payload: { state: 'OFF' } },
            ],
        })
        controller.automations.actionOutcome = ({ deviceId }) =>
            deviceId === STRIP_ID
                ? { outcome: 'unconfirmed', errorCode: 'dispatch_expired' }
                : { outcome: 'confirmed', errorCode: null }
        controller.automations.caller = { accountId: 'a-1', name: 'Ana' }
        await openAutomation(controller, 'Morning lights')
        expect(screen.getByText('No runs yet.')).toBeTruthy()

        await press('Run now')

        const history = within(await screen.findByLabelText('Run history'))
        expect(
            await history.findByText('Ran on time, partly failed')
        ).toBeTruthy()
        expect(history.getByText('Run now by Ana')).toBeTruthy()
        expect(history.getByText('Reading Lamp: Confirmed')).toBeTruthy()
        expect(
            history.getByText('Power Strip: Not confirmed (dispatch_expired)')
        ).toBeTruthy()
        expect(controller.automations.commands.map((c) => c.commandId)).toEqual(
            [
                expect.stringMatching(`^automation:${morning.id}:`),
                expect.stringMatching(`^automation:${morning.id}:`),
            ]
        )
    })

    it('shows skipped runs and pages back through older ones', async () => {
        const controller = home()
        controller.automations.timezone = 'America/New_York'
        const morning = controller.automations.create(MORNING)
        const [trigger] = controller.automations.get(morning.id).triggers
        for (let day = 1; day <= 12; day += 1) {
            const dueAt = `2026-11-${String(day).padStart(2, '0')}T07:00:00Z`
            controller.automations.recordRun({
                id: `00000000-0000-4000-8000-0000000001${String(day).padStart(2, '0')}`,
                automationId: morning.id,
                startedBy: {
                    kind: 'trigger',
                    triggerId: trigger?.id ?? '',
                    triggerKind: 'time',
                },
                chainDepth: 0,
                dueAt,
                ranAt: null,
                result: 'skipped',
                skipReason: day === 12 ? 'missed' : 'conditionNotMet',
                outcome: null,
                actions: [],
                finishedAt: dueAt,
            })
        }
        await openAutomation(controller, 'Morning lights')

        const history = () => within(screen.getByLabelText('Run history'))
        expect(
            await history().findByText(
                'Skipped: it was due more than 15 minutes before the Controller could run it'
            )
        ).toBeTruthy()
        expect(
            history().getAllByText('Started by trigger 1 (time)')
        ).toHaveLength(10)
        expect(history().getByText(/^Nov 12, 2026,? 2:00/)).toBeTruthy()

        await press('Show older runs')
        await waitFor(() =>
            expect(
                history().getAllByText('Started by trigger 1 (time)')
            ).toHaveLength(12)
        )
        expect(
            screen.queryByRole('button', { name: 'Show older runs' })
        ).toBeNull()

        await act(async () => {
            controller.automations.runNow(morning.id)
        })
        await waitFor(() =>
            expect(history().getByText(/^Run now by /)).toBeTruthy()
        )
        expect(
            history().getAllByText('Started by trigger 1 (time)')
        ).toHaveLength(12)
        expect(
            screen.queryByRole('button', { name: 'Show older runs' })
        ).toBeNull()
    })

    it('deletes an Automation after asking, then closes', async () => {
        const controller = home()
        controller.automations.create(MORNING)
        const rendered = await openAutomation(controller, 'Morning lights')

        await press('Delete Automation')
        expect(screen.getByText('Delete Morning lights?')).toBeTruthy()
        await press('Cancel')
        expect(controller.automations.list()).toHaveLength(1)

        await press('Delete Automation')
        await press('Delete')

        await waitFor(() =>
            expect(rendered.getSegments()).not.toContain('automation')
        )
        expect(controller.automations.list()).toHaveLength(0)
        await waitFor(() =>
            expect(screen.queryByLabelText('Morning lights')).toBeNull()
        )
    })

    function withFields(controller: FakeController): FakeController {
        controller.automations.stateFields.set(LAMP_ID, [
            {
                name: 'state',
                observable: true,
                settable: true,
                value: { kind: 'enum', values: ['ON', 'OFF'] },
            },
            {
                name: 'brightness',
                observable: true,
                settable: true,
                value: { kind: 'numeric', range: { min: 0, max: 254 } },
            },
        ])
        controller.automations.stateFields.set(SENSOR_ID, [
            {
                name: 'temperature',
                observable: true,
                settable: false,
                value: { kind: 'numeric', unit: '°C' },
            },
            {
                name: 'contact',
                observable: true,
                settable: false,
                value: { kind: 'boolean' },
            },
        ])
        controller.automations.stateFields.set(STRIP_ID, [
            {
                name: 'state',
                observable: false,
                settable: true,
                value: { kind: 'enum', values: ['ON', 'OFF'] },
            },
            {
                name: 'outlet_1',
                observable: true,
                settable: true,
                value: { kind: 'enum', values: ['ON', 'OFF'] },
            },
            {
                name: 'outlet_2',
                observable: true,
                settable: true,
                value: { kind: 'enum', values: ['ON', 'OFF'] },
            },
        ])
        return controller
    }

    async function openNew(controller: FakeController) {
        const rendered = await openList(controller)
        await press('New Automation')
        await screen.findByLabelText('Action 1')
        return rendered
    }

    it('creates an Automation from a time trigger and an action, then closes', async () => {
        const controller = withFields(home())
        const rendered = await openNew(controller)
        expect(rendered.getSegments().slice(2)).toEqual([
            '(energy)',
            'automation',
            'new',
        ])
        expect(
            screen.container.queryAll(
                (node) => node.props.stackPresentation === 'formSheet'
            )
        ).toHaveLength(0)
        expect(screen.getByText('Times are in Europe/London.')).toBeTruthy()

        await type('Name', 'Wake up')
        await typeIn('Trigger 1', 'Time', '06:45')
        for (const day of ['Sat', 'Sun']) await pressIn('Trigger 1', day)
        await pick('Action 1', 'Device', 'Reading Lamp')
        await pick('Action 1', 'On/off', 'On')
        await press('Create Automation')

        await waitFor(() =>
            expect(rendered.getSegments()).not.toContain('automation')
        )
        const [created] = controller.automations.list()
        expect(created?.name).toBe('Wake up')
        const saved = controller.automations.get(created?.id ?? '')
        expect(saved.triggers).toEqual([
            expect.objectContaining({
                kind: 'time',
                time: '06:45',
                weekdays: ['mon', 'tue', 'wed', 'thu', 'fri'],
            }),
        ])
        expect(saved.actions).toEqual([
            expect.objectContaining({
                deviceId: LAMP_ID,
                payload: { state: 'ON' },
            }),
        ])
        expect(await screen.findByLabelText('Wake up')).toBeTruthy()
    })

    it('offers times only once the Home timezone is set', async () => {
        const controller = withFields(home())
        controller.automations.timezone = null
        await openNew(controller)

        expect(options('Trigger 1', 'Type')).toEqual(['Device state'])
        expect(
            screen.getByText(
                'Set the Home timezone so Automations can run at set times.'
            )
        ).toBeTruthy()
        await press('Add condition')
        expect(options('Condition 1', 'Type')).toEqual(['Device state'])
    })

    it('offers sunrise and sunset only once the Home location is set', async () => {
        const controller = withFields(home())
        await openNew(controller)
        expect(options('Trigger 1', 'Type')).toEqual([
            'Time of day',
            'Once',
            'Device state',
        ])
        expect(
            screen.getByText(
                'Set the Home location in Settings to use sunrise and sunset.'
            )
        ).toBeTruthy()
        await press('Add condition')
        await pick('Condition 1', 'Type', 'Time window')
        expect(options('Condition 1', 'Starts at')).toEqual(['A time'])
    })

    it('saves a sunset trigger and a window that ends at sunrise', async () => {
        const controller = withFields(home())
        controller.automations.location = { latitude: 51.51, longitude: -0.13 }
        await openNew(controller)

        await type('Name', 'Evening')
        await pick('Trigger 1', 'Type', 'Sunrise or sunset')
        await pick('Trigger 1', 'Event', 'Sunset')
        await pick('Trigger 1', 'Offset', 'Before')
        await typeIn('Trigger 1', 'Minutes', '200')
        expect(problems()).toContain(
            'Trigger 1: the offset can be up to 180 whole minutes.'
        )
        expect(isDisabled('Create Automation')).toBe(true)
        await typeIn('Trigger 1', 'Minutes', '30')

        await press('Add condition')
        await pick('Condition 1', 'Type', 'Time window')
        await typeIn('Condition 1', 'Start time', '22:00')
        await pick('Condition 1', 'Ends at', 'Sunrise')
        await press('Create Automation')

        await waitFor(() =>
            expect(controller.automations.list()).toHaveLength(1)
        )
        const saved = controller.automations.get(
            controller.automations.list()[0]?.id ?? ''
        )
        expect(saved.triggers[0]).toEqual(
            expect.objectContaining({
                kind: 'sun',
                event: 'sunset',
                offsetMinutes: -30,
            })
        )
        expect(saved.conditions).toEqual([
            {
                kind: 'timeWindow',
                start: { kind: 'time', time: '22:00' },
                end: { kind: 'sun', event: 'sunrise', offsetMinutes: 0 },
            },
        ])
    })

    it('watches only fields a Device reports, with above and below for numbers', async () => {
        const controller = withFields(home())
        await openNew(controller)
        await pick('Trigger 1', 'Type', 'Device state')

        await pick('Trigger 1', 'Device', 'Hall Sensor')
        expect(options('Trigger 1', 'Field')).toEqual([
            'Temperature',
            'Contact',
        ])
        await pick('Trigger 1', 'Field', 'Contact')
        expect(options('Trigger 1', 'Match')).toEqual(['Equal to'])
        expect(options('Trigger 1', 'Value')).toEqual(['Closed', 'Open'])
        await pick('Trigger 1', 'Field', 'Temperature')
        expect(options('Trigger 1', 'Match')).toEqual([
            'Equal to',
            'Above',
            'Below',
        ])
        await pick('Trigger 1', 'Match', 'Above')
        await typeIn('Trigger 1', 'Value (°C)', '24.5')
        await typeIn('Trigger 1', 'Only after it holds for (minutes)', '10')
        await type('Name', 'Too warm')
        await press('Create Automation')

        await waitFor(() =>
            expect(controller.automations.list()).toHaveLength(1)
        )
        expect(
            controller.automations.get(
                controller.automations.list()[0]?.id ?? ''
            ).triggers[0]
        ).toEqual(
            expect.objectContaining({
                kind: 'state',
                deviceId: SENSOR_ID,
                field: 'temperature',
                match: { kind: 'above', threshold: 24.5 },
                holdMinutes: 10,
            })
        )
    })

    it('offers only settable fields and allowed values in actions', async () => {
        const controller = withFields(home())
        await openNew(controller)

        expect(options('Action 1', 'Device')).toEqual([
            'Power Strip',
            'Reading Lamp',
        ])
        await pick('Action 1', 'Device', 'Reading Lamp')
        await act(async () => {
            fireEvent(
                card('Action 1').getByLabelText('Set Brightness'),
                'valueChange',
                true
            )
        })
        expect(card('Action 1').getByText('From 0 to 254.')).toBeTruthy()
        await typeIn('Action 1', 'Brightness', '300')
        expect(problems()).toContain(
            'Action 1: Brightness must be from 0 to 254.'
        )
        expect(isDisabled('Create Automation')).toBe(true)
        await typeIn('Action 1', 'Brightness', '200')

        await press('Add action')
        await pick('Action 2', 'Device', 'Power Strip')
        await act(async () => {
            fireEvent(
                card('Action 2').getByLabelText('Set Outlet 2'),
                'valueChange',
                true
            )
        })
        expect(card('Action 2').getByLabelText('Set On/off').props.value).toBe(
            false
        )
        await pick('Action 2', 'Outlet 2', 'Off')
        await type('Name', 'Lights')
        await press('Create Automation')

        await waitFor(() =>
            expect(controller.automations.list()).toHaveLength(1)
        )
        expect(
            controller.automations
                .get(controller.automations.list()[0]?.id ?? '')
                .actions.map(({ deviceId, payload }) => ({ deviceId, payload }))
        ).toEqual([
            { deviceId: LAMP_ID, payload: { state: 'ON', brightness: 200 } },
            { deviceId: STRIP_ID, payload: { outlet_2: 'OFF' } },
        ])
    })

    it('explains the limits on triggers, conditions and actions', async () => {
        const controller = withFields(home())
        const full = controller.automations.create({
            ...MORNING,
            triggers: Array.from({ length: 10 }, (_, hour) => ({
                kind: 'time' as const,
                time: `0${hour}:00`,
                weekdays: ['mon' as const],
            })),
        })
        await openAutomation(controller, 'Morning lights')
        await press('Edit')

        expect(isDisabled('Add trigger')).toBe(true)
        expect(
            screen.getByText('An Automation can have up to 10 triggers.')
        ).toBeTruthy()
        expect(
            screen.getByText(
                'Up to 10 conditions and 25 actions. A Home can have 200 Automations.'
            )
        ).toBeTruthy()
        await press('Remove trigger 10')
        expect(isDisabled('Add trigger')).toBe(false)
        expect(full.triggers).toHaveLength(10)
    })

    it('warns when someone changes or deletes it while it is being edited', async () => {
        const controller = withFields(home())
        const morning = controller.automations.create(MORNING)
        await openAutomation(controller, 'Morning lights')
        await press('Edit')
        expect(screen.queryByText(/since you opened it/)).toBeNull()

        await act(async () => {
            controller.automations.update(morning.id, {
                ...MORNING,
                name: 'Their lights',
            })
        })
        expect(
            await screen.findByText(
                'Someone changed this Automation since you opened it'
            )
        ).toBeTruthy()
        expect(
            screen.getByText(
                'Saving replaces their changes. Loading their version replaces yours.'
            )
        ).toBeTruthy()
        expect(screen.getByLabelText('Name').props.value).toBe('Morning lights')

        await act(async () => {
            controller.automations.delete(morning.id)
        })
        expect(
            await screen.findByText(
                'Someone deleted this Automation since you opened it'
            )
        ).toBeTruthy()
        expect(isDisabled('Save Automation')).toBe(true)
    })

    it('checks for changes and deletion while editing when Core says it missed pushes', async () => {
        const controller = withFields(home())
        const morning = controller.automations.create(MORNING)
        await openAutomation(controller, 'Morning lights')
        await press('Edit')

        await act(async () => {
            controller.automations.losePushes(() => undefined)
        })
        expect(screen.queryByText(/since you opened it/)).toBeNull()

        await act(async () => {
            controller.automations.losePushes(() =>
                controller.automations.update(morning.id, {
                    ...MORNING,
                    name: 'Their lights',
                })
            )
        })
        expect(
            await screen.findByText(
                'Someone changed this Automation since you opened it'
            )
        ).toBeTruthy()
        expect(
            screen.getByText(
                'Saving replaces their changes. Loading their version replaces yours.'
            )
        ).toBeTruthy()

        await act(async () => {
            controller.automations.losePushes(() =>
                controller.automations.delete(morning.id)
            )
        })
        expect(
            await screen.findByText(
                'Someone deleted this Automation since you opened it'
            )
        ).toBeTruthy()
        expect(isDisabled('Save Automation')).toBe(true)
    })

    it('loads the other person’s version, and follows a rename in its title', async () => {
        const controller = withFields(home())
        const morning = controller.automations.create(MORNING)
        await openAutomation(controller, 'Morning lights')
        await press('Edit')
        expect(screen.getByText('Edit Morning lights')).toBeTruthy()
        await type('Name', 'My lights')

        await act(async () => {
            controller.automations.update(morning.id, {
                ...MORNING,
                name: 'Their lights',
                actions: [{ deviceId: LAMP_ID, payload: { state: 'OFF' } }],
            })
        })
        expect(await screen.findByText('Edit Their lights')).toBeTruthy()
        expect(screen.getByLabelText('Name').props.value).toBe('My lights')

        await press('Load their version')
        expect(screen.getByLabelText('Name').props.value).toBe('Their lights')
        expect(screen.queryByText(/since you opened it/)).toBeNull()
        await press('Save Automation')
        await waitFor(() =>
            expect(
                controller.automations.get(morning.id).actions[0]?.payload
            ).toEqual({ state: 'OFF' })
        )
    })

    it('shows the other person’s sun offset on the side they chose', async () => {
        const sunset = (offsetMinutes: number): AutomationInput => ({
            ...MORNING,
            triggers: [{ kind: 'sun', event: 'sunset', offsetMinutes }],
        })
        const controller = withFields(home())
        controller.automations.location = { latitude: 51.51, longitude: -0.13 }
        const evening = controller.automations.create(sunset(30))
        await openAutomation(controller, 'Morning lights')
        await press('Edit')
        const direction = () =>
            within(card('Trigger 1').getByLabelText('Offset'))
                .getAllByRole('button')
                .find((option) => option.props.accessibilityState.selected)
                ?.props.accessibilityLabel
        expect(direction()).toBe('After')
        await type('Name', 'My evening')

        await act(async () => {
            controller.automations.update(evening.id, sunset(-45))
        })
        await press('Load their version')
        expect(direction()).toBe('Before')
        expect(card('Trigger 1').getByLabelText('Minutes').props.value).toBe(
            '45'
        )

        await act(async () => {
            controller.automations.update(evening.id, sunset(0))
        })
        await press('Load their version')
        expect(direction()).toBe('At')
    })

    it('edits an Automation, keeping its triggers, and shows refusals', async () => {
        const controller = withFields(home())
        const morning = controller.automations.create(MORNING)
        const triggerIds = morning.triggers.map((trigger) => trigger.id)
        await openAutomation(controller, 'Morning lights')
        await press('Edit')

        expect(screen.getByLabelText('Name').props.value).toBe('Morning lights')
        await type('Name', 'Early lights')
        controller.automations.saveRefusal = () =>
            new ApiError(
                'value_not_allowed',
                'Reading Lamp does not accept that brightness',
                400,
                { deviceId: LAMP_ID, field: 'brightness' }
            )
        await press('Save Automation')
        expect(
            await screen.findByText(
                'Reading Lamp doesn’t accept that value for brightness.'
            )
        ).toBeTruthy()

        controller.automations.saveRefusal = null
        await press('Save Automation')
        expect(await screen.findByText('Early lights')).toBeTruthy()
        expect(screen.getByRole('button', { name: 'Run now' })).toBeTruthy()
        expect(
            controller.automations
                .get(morning.id)
                .triggers.map((trigger) => trigger.id)
        ).toEqual(triggerIds)
    })

    it('hides Automations when the Controller does not announce them', async () => {
        const controller = home([])
        await renderRouter(routes(controller), { initialUrl: '/energy' })
        await screen.findByRole('button', { name: /^Settings / })
        await act(async () => {})
        expect(
            screen.queryByRole('button', { name: /^Automations / })
        ).toBeNull()

        await renderRouter(routes(controller), {
            initialUrl: '/automations',
        })
        expect(
            await screen.findByText(
                'This Controller doesn’t run Automations yet. Update it to use them.'
            )
        ).toBeTruthy()
        expect(controller.automations.requests).toEqual([])
    })
})
