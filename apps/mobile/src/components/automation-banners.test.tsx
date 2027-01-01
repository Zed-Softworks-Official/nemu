import { ControllerProvider } from '@nemu/controller'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import type { AutomationInput, AutomationRun, Device } from '@nemu/protocol'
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

import { AutomationBanners } from '~/components/automation-banners'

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

const LAMP: Device = {
    id: LAMP_ID,
    name: 'Reading Lamp',
    type: 'light',
    protocol: 'zigbee',
    externalId: 'lamp-ext',
    online: true,
    state: { state: 'OFF' },
}

const MORNING: AutomationInput = {
    name: 'Morning lights',
    enabled: true,
    triggers: [{ kind: 'time', time: '07:00', weekdays: ['mon'] }],
    conditions: [],
    actions: [{ deviceId: LAMP_ID, payload: { state: 'ON' } }],
}

function routes(controller: FakeController) {
    const accessClientKeyStore = fakeAccessClientKeyStore({
        [controller.controllerId]: 'phone-access-client',
    })
    return {
        _layout: () => (
            <ControllerProvider
                accessClientKeyStore={accessClientKeyStore}
                connectors={fakeControllerConnectors(controller)}
                controllerId={controller.controllerId}
            >
                <Slot />
            </ControllerProvider>
        ),
        '(app)/_layout': require('../app/(app)/_layout'),
        '(app)/(tabs)/_layout': require('../app/(app)/(tabs)/_layout'),
        '(app)/(tabs)/(home,devices,energy)/_layout': require('../app/(app)/(tabs)/(home,devices,energy)/_layout'),
        '(app)/(tabs)/(home)/index': () => <AutomationBanners />,
        '(app)/(tabs)/(devices)/devices': () => <Text>Devices tab</Text>,
        '(app)/(tabs)/(energy)/energy': () => <Text>Energy tab</Text>,
        '(app)/(tabs)/(home,devices,energy)/automation/[automationId]': require('../app/(app)/(tabs)/(home,devices,energy)/automation/[automationId]'),
    }
}

const SKIPPED_AT = '2026-06-01T10:00:00.000Z'

function skippedRun(automationId: string, at: string): AutomationRun {
    return {
        id: '00000000-0000-4000-8000-0000000000f1',
        automationId,
        startedBy: {
            kind: 'trigger',
            triggerId: '00000000-0000-4000-8000-0000000000f2',
            triggerKind: 'time',
        },
        chainDepth: 0,
        dueAt: at,
        ranAt: null,
        result: 'skipped',
        skipReason: 'missed',
        outcome: null,
        actions: [],
        finishedAt: at,
    }
}

function troubledHome(features?: string[]) {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: ['phone-access-client'],
        lanReachable: true,
        devices: [structuredClone(LAMP)],
        ...(features ? { features } : {}),
    })
    controller.automations.timezone = 'Asia/Tokyo'
    const morning = controller.automations.create(MORNING)
    const evening = controller.automations.create({
        ...MORNING,
        name: 'Evening lights',
    })
    controller.automations.actionOutcome = () => ({
        outcome: 'failed',
        errorCode: 'unavailable',
    })
    controller.automations.runNow(morning.id)
    controller.automations.recordRun(skippedRun(evening.id, SKIPPED_AT))
    controller.automations.markNeedsAttention(evening.id, {
        reason: 'deviceRemoved',
        devices: [{ deviceId: LAMP_ID, deviceName: 'Old Lamp' }],
    })
    controller.automations.schedulesPaused = {
        since: '2026-06-01T09:30:00.000Z',
    }
    return { controller, morning, evening }
}

const banner = (title: string) => screen.findByLabelText(title)

describe('Automation banners on the phone (NEM-422)', () => {
    it('shows a Member failed and skipped runs and Automations needing attention', async () => {
        const { controller } = troubledHome()
        await renderRouter(routes(controller), { initialUrl: '/' })

        const failed = within(await banner('Morning lights failed'))
        expect(
            failed.getByText(
                /^Its last run failed on .+: none of its Devices did what it asked\.$/
            )
        ).toBeTruthy()
        const skipped = within(await banner('Evening lights was skipped'))
        expect(
            skipped.getByText(
                /^Its last run on Jun 1, 2026, 7:00\sPM was skipped because it was due more than 15 minutes before the Controller could run it\.$/
            )
        ).toBeTruthy()
        const needs = within(await banner('Evening lights needs attention'))
        expect(
            needs.getByText(
                'Old Lamp was removed. Edit the Automation to fix it.'
            )
        ).toBeTruthy()
        expect(screen.queryByLabelText('Schedules are paused')).toBeNull()
    })

    it('opens the Automation from its banner', async () => {
        const { controller, morning } = troubledHome()
        const rendered = await renderRouter(routes(controller), {
            initialUrl: '/',
        })

        const failed = within(await banner('Morning lights failed'))
        await act(async () => {
            fireEvent.press(
                failed.getByRole('button', { name: /^View Automation: / })
            )
        })

        expect(rendered.getSegments()).toEqual([
            '(app)',
            '(tabs)',
            '(home)',
            'automation',
            '[automationId]',
        ])
        expect(rendered.getSearchParams()).toEqual({
            automationId: morning.id,
        })
    })

    it('tells an Owner that schedules are paused', async () => {
        const { controller } = troubledHome()
        controller.role = 'owner'
        await renderRouter(routes(controller), { initialUrl: '/' })

        const paused = within(await banner('Schedules are paused'))
        expect(
            paused.getByText(
                /clock isn’t synchronized, so Automations won’t run on their schedules/
            )
        ).toBeTruthy()
        expect(
            paused.getByText(/Paused since Jun 1, 2026, 6:30\sPM\.$/)
        ).toBeTruthy()
        expect(paused.queryByRole('button')).toBeNull()
    })

    it('clears a failed run once a later run succeeds, and keeps dismissed banners hidden', async () => {
        const { controller, morning } = troubledHome()
        await renderRouter(routes(controller), { initialUrl: '/' })
        await banner('Morning lights failed')

        controller.automations.actionOutcome = () => ({
            outcome: 'confirmed',
            errorCode: null,
        })
        await act(async () => {
            controller.automations.runNow(morning.id)
        })
        await waitFor(() =>
            expect(screen.queryByLabelText('Morning lights failed')).toBeNull()
        )

        const skipped = within(await banner('Evening lights was skipped'))
        await act(async () => {
            fireEvent.press(skipped.getByRole('button', { name: /^Dismiss: / }))
        })
        expect(
            skipped.getByText('Dismiss “Evening lights was skipped”?')
        ).toBeTruthy()
        await act(async () => {
            fireEvent.press(skipped.getByRole('button', { name: 'Cancel' }))
        })
        expect(skipped.getByText('Evening lights was skipped')).toBeTruthy()

        await act(async () => {
            fireEvent.press(skipped.getByRole('button', { name: /^Dismiss: / }))
        })
        await act(async () => {
            fireEvent.press(skipped.getByRole('button', { name: 'Dismiss' }))
        })
        expect(screen.queryByLabelText('Evening lights was skipped')).toBeNull()
        expect(await banner('Evening lights needs attention')).toBeTruthy()
    })

    it('reads the summary again when Core says it missed pushes', async () => {
        const { controller, morning } = troubledHome()
        await renderRouter(routes(controller), { initialUrl: '/' })
        await banner('Morning lights failed')

        controller.automations.actionOutcome = () => ({
            outcome: 'confirmed',
            errorCode: null,
        })
        await act(async () => {
            controller.automations.losePushes(() =>
                controller.automations.runNow(morning.id)
            )
        })
        await waitFor(() =>
            expect(screen.queryByLabelText('Morning lights failed')).toBeNull()
        )
    })

    it('shows no banners on a Controller without Automations', async () => {
        const { controller } = troubledHome([])
        controller.role = 'owner'
        const session = jest.spyOn(controller, 'session')
        await renderRouter(routes(controller), { initialUrl: '/' })

        await act(async () => {})
        await waitFor(() => expect(session).toHaveBeenCalled())
        await act(async () => {})
        expect(screen.queryByLabelText('Schedules are paused')).toBeNull()
        expect(screen.queryByLabelText('Morning lights failed')).toBeNull()
    })
})
