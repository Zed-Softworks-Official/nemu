import type { FakeController } from '@nemu/controller/testing'
import { ApiError, type AutomationInput } from '@nemu/protocol'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    automationHome,
    FRONT_DOOR_ID,
    HEATER_PLUG_ID,
    MORNING_LIGHT,
    PORCH_LIGHT_ID,
    STRIP_ID,
} from '~/components/automations/test-home'
import { renderWithController } from '~/test/render-with-controller'
import NewAutomationPage from './page'

vi.mock('@clerk/nextjs/server', () => ({
    auth: { protect: async () => ({}) },
}))

const push = vi.fn()
vi.mock('next/navigation', () => ({
    useRouter: () => ({ push }),
}))

beforeEach(() => {
    push.mockReset()
})

async function renderEditor(controller: FakeController) {
    const user = userEvent.setup()
    renderWithController(await NewAutomationPage(), controller)
    await screen.findByRole('group', { name: 'Trigger 1' })
    return user
}

function part(name: string): HTMLElement {
    return screen.getByRole('group', { name })
}

function saveButton(): HTMLElement {
    return screen.getByRole('button', { name: 'Save Automation' })
}

/** Names it and keeps the action it starts with: the porch light on. */
async function nameAndAction(user: UserEvent, name = 'Porch on') {
    await user.type(screen.getByLabelText('Name'), name)
    const action = part('Action 1')
    expect(within(action).getByLabelText('Device')).toHaveValue(PORCH_LIGHT_ID)
    expect(within(action).getByLabelText('On/off value')).toHaveValue('ON')
}

/** Saves and returns what reached the Controller. */
async function save(
    user: UserEvent,
    controller: FakeController
): Promise<AutomationInput> {
    await user.click(saveButton())
    await waitFor(() => expect(controller.automations.list()).toHaveLength(1))
    const [summary] = controller.automations.list()
    const saved = controller.automations.get(summary?.id ?? '')
    await waitFor(() =>
        expect(push).toHaveBeenCalledWith(`/automations/${saved.id}`)
    )
    return saved
}

async function chooseTrigger(user: UserEvent, kind: string) {
    await user.selectOptions(within(part('Trigger 1')).getByLabelText('Kind'), [
        kind,
    ])
}

async function chooseStateTrigger(
    user: UserEvent,
    deviceId: string,
    field: string
) {
    await chooseTrigger(user, 'state')
    const trigger = part('Trigger 1')
    await user.selectOptions(within(trigger).getByLabelText('Device'), [
        deviceId,
    ])
    await user.selectOptions(within(trigger).getByLabelText('Field'), [field])
}

describe.each([
    ['a Local link', true],
    ['the Relay', false],
])('Creating an Automation over %s', (_path, lanReachable) => {
    it('saves a time of day on chosen weekdays', async () => {
        const controller = automationHome({ lanReachable })
        const user = await renderEditor(controller)
        await nameAndAction(user)

        const trigger = part('Trigger 1')
        const time = within(trigger).getByLabelText('Time')
        await user.clear(time)
        await user.type(time, '06:45')
        await user.click(within(trigger).getByLabelText('Sat'))
        await user.click(within(trigger).getByLabelText('Sun'))

        const saved = await save(user, controller)
        expect(saved).toMatchObject({
            name: 'Porch on',
            enabled: true,
            triggers: [
                {
                    kind: 'time',
                    time: '06:45',
                    weekdays: ['mon', 'tue', 'wed', 'thu', 'fri'],
                },
            ],
            conditions: [],
            actions: [{ deviceId: PORCH_LIGHT_ID, payload: { state: 'ON' } }],
        })
    })
})

describe('A new Automation', () => {
    it('can be saved switched off', async () => {
        const controller = automationHome()
        const user = await renderEditor(controller)
        await nameAndAction(user)
        const enabled = screen.getByRole('switch', { name: 'Enabled' })
        expect(enabled).toBeChecked()

        await user.click(enabled)

        const saved = await save(user, controller)
        expect(saved.enabled).toBe(false)
    })
})

describe('The trigger editor', () => {
    it('saves a one-off date and time', async () => {
        const controller = automationHome()
        const user = await renderEditor(controller)
        await nameAndAction(user)
        await chooseTrigger(user, 'oneOff')

        const trigger = part('Trigger 1')
        const date = within(trigger).getByLabelText('Date')
        await user.clear(date)
        await user.type(date, '2026-12-24')
        const time = within(trigger).getByLabelText('Time')
        await user.clear(time)
        await user.type(time, '18:30')

        expect((await save(user, controller)).triggers).toMatchObject([
            { kind: 'oneOff', date: '2026-12-24', time: '18:30' },
        ])
    })

    it('offers sunrise and sunset only once the Home location is set', async () => {
        await renderEditor(automationHome())
        const kinds = within(part('Trigger 1')).getByLabelText('Kind')
        expect(
            within(kinds).queryByRole('option', { name: 'Sunrise or sunset' })
        ).toBeNull()
    })

    it('saves sunset with an offset', async () => {
        const controller = automationHome()
        controller.automations.location = { latitude: 51.51, longitude: -0.13 }
        const user = await renderEditor(controller)
        await nameAndAction(user)
        await chooseTrigger(user, 'sun')

        const trigger = part('Trigger 1')
        await user.selectOptions(within(trigger).getByLabelText('Event'), [
            'sunset',
        ])
        const offset = within(trigger).getByLabelText('Offset (minutes)')
        await user.clear(offset)
        await user.type(offset, '-30')

        expect((await save(user, controller)).triggers).toMatchObject([
            { kind: 'sun', event: 'sunset', offsetMinutes: -30 },
        ])
    })

    it('refuses a sun offset beyond three hours', async () => {
        const controller = automationHome()
        controller.automations.location = { latitude: 51.51, longitude: -0.13 }
        const user = await renderEditor(controller)
        await nameAndAction(user)
        await chooseTrigger(user, 'sun')
        const offset = within(part('Trigger 1')).getByLabelText(
            'Offset (minutes)'
        )
        await user.clear(offset)
        await user.type(offset, '200')

        expect(
            screen.getByText(
                'Trigger 1: the offset is whole minutes from -180 to 180.'
            )
        ).toBeInTheDocument()
        expect(saveButton()).toBeDisabled()
    })

    it('saves a state change into a value, held for some minutes', async () => {
        const controller = automationHome()
        const user = await renderEditor(controller)
        await nameAndAction(user)
        await chooseStateTrigger(user, FRONT_DOOR_ID, 'contact')

        const trigger = part('Trigger 1')
        const match = within(trigger).getByLabelText('Match')
        expect(
            within(match)
                .getAllByRole('option')
                .map((option) => option.textContent)
        ).toEqual(['is'])
        expect(
            within(within(trigger).getByLabelText('Value'))
                .getAllByRole('option')
                .map((option) => option.textContent)
        ).toEqual(['Closed', 'Open'])
        await user.selectOptions(within(trigger).getByLabelText('Value'), [
            'false',
        ])
        await user.type(
            within(trigger).getByLabelText('Only after it holds for (minutes)'),
            '10'
        )

        expect((await save(user, controller)).triggers).toMatchObject([
            {
                kind: 'state',
                deviceId: FRONT_DOOR_ID,
                field: 'contact',
                match: { kind: 'equals', value: false },
                holdMinutes: 10,
            },
        ])
    })

    it('saves a numeric threshold', async () => {
        const controller = automationHome()
        const user = await renderEditor(controller)
        await nameAndAction(user)
        await chooseStateTrigger(user, HEATER_PLUG_ID, 'power')

        const trigger = part('Trigger 1')
        await user.selectOptions(within(trigger).getByLabelText('Match'), [
            'above',
        ])
        const threshold = within(trigger).getByLabelText('Value (W)')
        await user.clear(threshold)
        await user.type(threshold, '100')

        expect((await save(user, controller)).triggers).toMatchObject([
            {
                kind: 'state',
                deviceId: HEATER_PLUG_ID,
                field: 'power',
                match: { kind: 'above', threshold: 100 },
                holdMinutes: null,
            },
        ])
    })

    it('offers only Devices and fields that report state', async () => {
        const user = await renderEditor(automationHome())
        await chooseTrigger(user, 'state')
        const trigger = part('Trigger 1')

        await user.selectOptions(within(trigger).getByLabelText('Device'), [
            STRIP_ID,
        ])
        const fields = within(trigger).getByLabelText('Field')
        expect(
            within(fields)
                .getAllByRole('option')
                .map((option) => option.textContent)
        ).toEqual(['Outlet 1', 'Outlet 2'])
    })

    it('explains the trigger limit', async () => {
        const user = await renderEditor(automationHome())
        for (let added = 1; added < 10; added++) {
            await user.click(
                screen.getByRole('button', { name: 'Add trigger' })
            )
        }

        expect(screen.getByRole('group', { name: 'Trigger 10' })).toBeTruthy()
        expect(
            screen.getByRole('button', { name: 'Add trigger' })
        ).toBeDisabled()
        expect(
            screen.getByText('An Automation can have at most 10 triggers.')
        ).toBeInTheDocument()
    })
})

describe('The condition editor', () => {
    async function addCondition(user: UserEvent, kind: string) {
        await user.click(screen.getByRole('button', { name: 'Add condition' }))
        await user.selectOptions(
            within(part('Condition 1')).getByLabelText('Kind'),
            [kind]
        )
        return part('Condition 1')
    }

    it('saves a time window that wraps past midnight', async () => {
        const controller = automationHome()
        const user = await renderEditor(controller)
        await nameAndAction(user)
        const condition = await addCondition(user, 'timeWindow')

        const start = within(condition).getByLabelText('Start time')
        await user.clear(start)
        await user.type(start, '22:00')
        const end = within(condition).getByLabelText('End time')
        await user.clear(end)
        await user.type(end, '06:00')

        expect((await save(user, controller)).conditions).toEqual([
            {
                kind: 'timeWindow',
                start: { kind: 'time', time: '22:00' },
                end: { kind: 'time', time: '06:00' },
            },
        ])
    })

    it('saves sunset to sunrise once the location is set', async () => {
        const controller = automationHome()
        controller.automations.location = { latitude: 51.51, longitude: -0.13 }
        const user = await renderEditor(controller)
        await nameAndAction(user)
        const condition = await addCondition(user, 'timeWindow')

        await user.selectOptions(
            within(condition).getByLabelText('Starts at'),
            ['sunset']
        )
        await user.selectOptions(within(condition).getByLabelText('Ends at'), [
            'sunrise',
        ])

        expect((await save(user, controller)).conditions).toEqual([
            {
                kind: 'timeWindow',
                start: { kind: 'sun', event: 'sunset', offsetMinutes: 0 },
                end: { kind: 'sun', event: 'sunrise', offsetMinutes: 0 },
            },
        ])
    })

    it('refuses a window that starts and ends at the same time', async () => {
        const user = await renderEditor(automationHome())
        await nameAndAction(user)
        const condition = await addCondition(user, 'timeWindow')
        const end = within(condition).getByLabelText('End time')
        await user.clear(end)
        await user.type(end, '22:00')
        const start = within(condition).getByLabelText('Start time')
        await user.clear(start)
        await user.type(start, '22:00')

        expect(
            screen.getByText(
                'Condition 1: a time window needs two different times.'
            )
        ).toBeInTheDocument()
        expect(saveButton()).toBeDisabled()
    })

    it('saves weekdays', async () => {
        const controller = automationHome()
        const user = await renderEditor(controller)
        await nameAndAction(user)
        const condition = await addCondition(user, 'weekdays')
        for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']) {
            await user.click(within(condition).getByLabelText(day))
        }

        expect((await save(user, controller)).conditions).toEqual([
            { kind: 'weekdays', weekdays: ['sat', 'sun'] },
        ])
    })

    it('saves a Device state', async () => {
        const controller = automationHome()
        const user = await renderEditor(controller)
        await nameAndAction(user)
        const condition = await addCondition(user, 'state')
        await user.selectOptions(within(condition).getByLabelText('Device'), [
            PORCH_LIGHT_ID,
        ])
        await user.selectOptions(within(condition).getByLabelText('Field'), [
            'state',
        ])
        const value = within(condition).getByLabelText('Value')
        expect(
            within(value)
                .getAllByRole('option')
                .map((option) => option.textContent)
        ).toEqual(['On', 'Off'])
        await user.selectOptions(value, ['OFF'])

        expect((await save(user, controller)).conditions).toMatchObject([
            {
                kind: 'state',
                deviceId: PORCH_LIGHT_ID,
                field: 'state',
                match: { kind: 'equals', value: 'OFF' },
            },
        ])
    })
})

describe('The action editor', () => {
    it('offers only Devices and fields an action can set, with their values', async () => {
        const user = await renderEditor(automationHome())
        const action = part('Action 1')
        const devices = within(action).getByLabelText('Device')
        expect(
            within(devices)
                .getAllByRole('option')
                .map((option) => option.textContent)
        ).toEqual([
            'Choose a Device',
            'Desk Strip',
            'Heater Plug',
            'Porch Light',
        ])

        await user.selectOptions(devices, [HEATER_PLUG_ID])
        expect(within(action).getByLabelText('Set On/off')).toBeInTheDocument()
        expect(within(action).queryByLabelText('Set Power')).toBeNull()
    })

    it('saves several values and refuses one out of range', async () => {
        const controller = automationHome()
        const user = await renderEditor(controller)
        await nameAndAction(user)
        const action = part('Action 1')
        await user.click(within(action).getByLabelText('Set Brightness'))
        const brightness = within(action).getByLabelText('Brightness value')
        await user.clear(brightness)
        await user.type(brightness, '300')

        expect(
            screen.getByText('Action 1: Brightness must be from 0 to 254.')
        ).toBeInTheDocument()
        expect(saveButton()).toBeDisabled()

        await user.clear(brightness)
        await user.type(brightness, '128')
        expect((await save(user, controller)).actions).toMatchObject([
            {
                deviceId: PORCH_LIGHT_ID,
                payload: { state: 'ON', brightness: 128 },
            },
        ])
    })

    it('sets one strip outlet per action', async () => {
        const controller = automationHome()
        const user = await renderEditor(controller)
        await user.type(screen.getByLabelText('Name'), 'Desk off')
        const action = part('Action 1')
        await user.selectOptions(within(action).getByLabelText('Device'), [
            STRIP_ID,
        ])
        await user.click(within(action).getByLabelText('Set Outlet 1'))
        expect(within(action).getByLabelText('Set On/off')).not.toBeChecked()
        await user.click(within(action).getByLabelText('Set Outlet 2'))

        // Setting an outlet sets only that outlet.
        expect(within(action).getByLabelText('Set Outlet 1')).not.toBeChecked()
        await user.selectOptions(
            within(action).getByLabelText('Outlet 2 value'),
            ['OFF']
        )
        expect((await save(user, controller)).actions).toMatchObject([
            { deviceId: STRIP_ID, payload: { outlet_2: 'OFF' } },
        ])
    })

    it('explains the action limit', async () => {
        const user = await renderEditor(automationHome())
        for (let added = 1; added < 25; added++) {
            await user.click(screen.getByRole('button', { name: 'Add action' }))
        }

        expect(
            screen.getByRole('button', { name: 'Add action' })
        ).toBeDisabled()
        expect(
            screen.getByText('An Automation can have at most 25 actions.')
        ).toBeInTheDocument()
    })
})

describe('Saving an Automation', () => {
    it('needs a name and something to set', async () => {
        const user = await renderEditor(automationHome())

        expect(saveButton()).toBeDisabled()
        expect(screen.getByText('Give it a name.')).toBeInTheDocument()

        await nameAndAction(user)
        expect(saveButton()).toBeEnabled()

        await user.click(within(part('Action 1')).getByLabelText('Set On/off'))
        expect(
            screen.getByText('Action 1: choose something to set.')
        ).toBeInTheDocument()
        expect(saveButton()).toBeDisabled()
    })

    it('offers times only once the Home timezone is set', async () => {
        const controller = automationHome({ timezone: null })
        const user = await renderEditor(controller)
        await nameAndAction(user)

        const kinds = within(part('Trigger 1')).getByLabelText('Kind')
        expect(
            within(kinds)
                .getAllByRole('option')
                .map((option) => option.textContent)
        ).toEqual(['Device state'])
        expect(
            screen.getByRole('link', { name: 'Home settings' })
        ).toHaveAttribute('href', '/settings')
        expect(saveButton()).toBeEnabled()

        await user.click(screen.getByRole('button', { name: 'Add condition' }))
        const conditionKinds = within(part('Condition 1')).getByLabelText(
            'Kind'
        )
        expect(
            within(conditionKinds)
                .getAllByRole('option')
                .map((option) => option.textContent)
        ).toEqual(['Device state'])
    })

    it('reads times in the Home timezone', async () => {
        const controller = automationHome({ timezone: 'Asia/Tokyo' })
        await renderEditor(controller)

        expect(
            screen.getByText('Times are in the Home timezone, Asia/Tokyo.')
        ).toBeInTheDocument()
    })

    it('explains the Home limit when the Controller refuses', async () => {
        const controller = automationHome()
        for (let index = 0; index < 200; index++) {
            controller.automations.create({
                ...MORNING_LIGHT,
                name: `Automation ${index}`,
            })
        }
        const user = await renderEditor(controller)
        await nameAndAction(user)

        await user.click(saveButton())

        expect(
            await screen.findByText(
                'This Home has 200 Automations, the most it can have. Delete one to add another.'
            )
        ).toBeInTheDocument()
        expect(push).not.toHaveBeenCalled()
    })

    it('explains a value the Device refuses', async () => {
        const controller = automationHome()
        controller.automations.saveRefusal = () =>
            new ApiError('value_not_allowed', 'Not allowed', 400, {
                deviceId: PORCH_LIGHT_ID,
                field: 'state',
            })
        const user = await renderEditor(controller)
        await nameAndAction(user)

        await user.click(saveButton())

        expect(
            await screen.findByText(
                "Porch Light doesn't accept that value for on/off."
            )
        ).toBeInTheDocument()
    })
})
