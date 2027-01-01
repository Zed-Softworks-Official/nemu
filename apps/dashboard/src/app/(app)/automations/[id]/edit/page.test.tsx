import type { FakeController } from '@nemu/controller/testing'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    automationHome,
    DOOR_OPEN,
    HEATER_PLUG_ID,
    MORNING_LIGHT,
    PORCH_LIGHT_ID,
} from '~/components/automations/test-home'
import { renderWithController } from '~/test/render-with-controller'
import { chooseOption } from '~/test/select-testing'
import EditAutomationPage from './page'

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

async function renderEdit(controller: FakeController, id: string) {
    const user = userEvent.setup()
    renderWithController(
        await EditAutomationPage({ params: Promise.resolve({ id }) }),
        controller
    )
    await screen.findByRole('group', { name: 'Trigger 1' })
    return user
}

describe('Editing an Automation', () => {
    it('starts from what it does and keeps its triggers', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        controller.automations.caller = {
            accountId: 'account-2',
            name: 'Second Person',
        }
        const user = await renderEdit(controller, created.id)

        const name = screen.getByLabelText('Name')
        expect(name).toHaveValue('Morning light')
        expect(
            within(
                screen.getByRole('group', { name: 'Trigger 1' })
            ).getByLabelText('Time')
        ).toHaveValue('07:00')
        await user.clear(name)
        await user.type(name, 'Weekday light')
        await user.click(
            screen.getByRole('button', { name: 'Save Automation' })
        )

        await waitFor(() =>
            expect(push).toHaveBeenCalledWith(`/automations/${created.id}`)
        )
        const saved = controller.automations.get(created.id)
        expect(saved.name).toBe('Weekday light')
        expect(saved.triggers.map((trigger) => trigger.id)).toEqual(
            created.triggers.map((trigger) => trigger.id)
        )
        expect(saved.lastEditedBy?.name).toBe('Second Person')
        expect(saved.createdBy?.name).toBe('Fake Account')
    })

    it('keeps a disabled Automation disabled', async () => {
        const controller = automationHome()
        const created = controller.automations.create(DOOR_OPEN)
        const user = await renderEdit(controller, created.id)

        await user.click(
            screen.getByRole('button', { name: 'Save Automation' })
        )

        await waitFor(() => expect(push).toHaveBeenCalled())
        expect(controller.automations.get(created.id).enabled).toBe(false)
    })

    it('asks for another Device when one it uses was removed', async () => {
        const controller = automationHome()
        const created = controller.automations.create(DOOR_OPEN)
        controller.devices = controller.devices.filter(
            (device) => device.id !== HEATER_PLUG_ID
        )
        controller.automations.stateFields.delete(HEATER_PLUG_ID)
        const user = await renderEdit(controller, created.id)

        const action = screen.getByRole('group', { name: 'Action 1' })
        expect(within(action).getByLabelText('Device')).toHaveTextContent(
            'Heater Plug (removed)'
        )
        expect(
            screen.getByText('Action 1: Heater Plug can’t be set.')
        ).toBeInTheDocument()

        await chooseOption(
            user,
            within(action).getByLabelText('Device'),
            'Porch Light'
        )
        expect(within(action).getByLabelText('Set On/off')).toBeChecked()
        await user.click(
            screen.getByRole('button', { name: 'Save Automation' })
        )

        await waitFor(() => expect(push).toHaveBeenCalled())
        expect(controller.automations.get(created.id).actions).toMatchObject([
            { deviceId: PORCH_LIGHT_ID, payload: { state: 'ON' } },
        ])
    })

    it('says a Device that is still in the Home has nothing to set', async () => {
        const controller = automationHome()
        const created = controller.automations.create(DOOR_OPEN)
        controller.automations.stateFields.set(HEATER_PLUG_ID, [])
        await renderEdit(controller, created.id)

        expect(
            within(
                screen.getByRole('group', { name: 'Action 1' })
            ).getByLabelText('Device')
        ).toHaveTextContent('Heater Plug (nothing to set)')
    })

    it('shows the other person’s sun offset on the side they chose', async () => {
        const sunset = (offsetMinutes: number) => ({
            ...MORNING_LIGHT,
            triggers: [
                {
                    kind: 'sun' as const,
                    event: 'sunset' as const,
                    offsetMinutes,
                },
            ],
        })
        const controller = automationHome()
        controller.automations.location = { latitude: 51.5, longitude: -0.12 }
        const created = controller.automations.create(sunset(30))
        const user = await renderEdit(controller, created.id)
        const offset = () => screen.getByLabelText('Offset')
        expect(offset()).toHaveTextContent('After')

        for (const [theirs, side] of [
            [-45, 'Before'],
            [0, 'At'],
        ] as const) {
            act(() => {
                controller.automations.update(created.id, sunset(theirs))
            })
            await user.click(
                await screen.findByRole('button', {
                    name: 'Load their version',
                })
            )
            await waitFor(() => expect(offset()).toHaveTextContent(side))
        }
        expect(screen.queryByLabelText('Minutes')).toBeNull()

        await chooseOption(user, offset(), 'Before')
        await user.type(screen.getByLabelText('Minutes'), '{Backspace}20')
        expect(offset()).toHaveTextContent('Before')
        await user.click(
            screen.getByRole('button', { name: 'Save Automation' })
        )
        await waitFor(() => expect(push).toHaveBeenCalled())
        expect(
            controller.automations.get(created.id).triggers[0]
        ).toMatchObject({ offsetMinutes: -20 })
    })

    it('warns when someone changes it while it is open', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        const user = await renderEdit(controller, created.id)
        expect(screen.queryByText(/since you opened it/)).toBeNull()

        act(() => {
            controller.automations.update(created.id, {
                ...MORNING_LIGHT,
                name: 'Their light',
            })
        })

        expect(
            await screen.findByText(
                'Someone changed this Automation since you opened it'
            )
        ).toBeInTheDocument()
        await user.click(
            screen.getByRole('button', { name: 'Save Automation' })
        )
        await waitFor(() => expect(push).toHaveBeenCalled())
        expect(controller.automations.get(created.id).name).toBe(
            'Morning light'
        )
    })

    it('loads the other person’s version instead of replacing it', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        const user = await renderEdit(controller, created.id)
        await user.type(screen.getByLabelText('Name'), ' (mine)')

        act(() => {
            controller.automations.update(created.id, {
                ...MORNING_LIGHT,
                name: 'Their light',
                actions: [
                    { deviceId: PORCH_LIGHT_ID, payload: { state: 'OFF' } },
                ],
            })
        })
        await user.click(
            await screen.findByRole('button', { name: 'Load their version' })
        )

        expect(screen.getByLabelText('Name')).toHaveValue('Their light')
        expect(screen.queryByText(/since you opened it/)).toBeNull()
        await user.click(
            screen.getByRole('button', { name: 'Save Automation' })
        )
        await waitFor(() => expect(push).toHaveBeenCalled())
        expect(controller.automations.get(created.id)).toMatchObject({
            name: 'Their light',
            actions: [{ deviceId: PORCH_LIGHT_ID, payload: { state: 'OFF' } }],
        })
    })

    it('waits for the Home timezone before saving a time trigger', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        controller.automations.timezone = null
        await renderEdit(controller, created.id)

        expect(
            screen.getByText(/Set the Home timezone before saving/)
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Save Automation' })
        ).toBeDisabled()
    })

    it('warns when it is deleted while open, and keeps it from being saved', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        await renderEdit(controller, created.id)

        act(() => {
            controller.automations.delete(created.id)
        })

        expect(
            await screen.findByText(
                'Someone deleted this Automation since you opened it'
            )
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Save Automation' })
        ).toBeDisabled()
    })

    it('re-reads it when Home events were missed', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        const other = controller.automations.create({
            ...MORNING_LIGHT,
            name: 'Hall light',
        })
        await renderEdit(controller, created.id)

        act(() => {
            controller.automations.losePushes(() =>
                controller.automations.update(other.id, {
                    ...MORNING_LIGHT,
                    name: 'Landing light',
                })
            )
        })
        await act(async () => {})
        expect(screen.queryByText(/since you opened it/)).toBeNull()

        act(() => {
            controller.automations.losePushes(() =>
                controller.automations.update(created.id, {
                    ...MORNING_LIGHT,
                    name: 'Their light',
                })
            )
        })
        expect(
            await screen.findByText(
                'Someone changed this Automation since you opened it'
            )
        ).toBeInTheDocument()

        act(() => {
            controller.automations.losePushes(() =>
                controller.automations.delete(created.id)
            )
        })
        expect(
            await screen.findByText(
                'Someone deleted this Automation since you opened it'
            )
        ).toBeInTheDocument()
    })

    it('does not warn about its own save', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        const user = await renderEdit(controller, created.id)

        await user.click(
            screen.getByRole('button', { name: 'Save Automation' })
        )

        await waitFor(() => expect(push).toHaveBeenCalled())
        expect(screen.queryByText(/since you opened it/)).toBeNull()
    })

    it('says so when it was already deleted', async () => {
        const controller = automationHome()
        renderWithController(
            await EditAutomationPage({
                params: Promise.resolve({ id: crypto.randomUUID() }),
            }),
            controller
        )

        expect(
            await screen.findByText('This Automation was deleted')
        ).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    })
})
