import { DISCARD_AUTOMATION_CHANGES_CONFIRMATION } from '@nemu/controller'
import { type FakeController, FakeTransport } from '@nemu/controller/testing'
import { ApiError, AUTOMATION_ERROR_CODES } from '@nemu/protocol'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AutomationPage from '~/app/(app)/automations/[id]/page'
import {
    automationHome,
    DOOR_OPEN,
    HEATER_PLUG_ID,
    MORNING_LIGHT,
    PORCH_LIGHT_ID,
} from '~/components/automations/test-home'
import { renderWithController } from '~/test/render-with-controller'
import { chooseOption } from '~/test/select-testing'

vi.mock('@clerk/nextjs/server', () => ({
    auth: { protect: async () => ({}) },
}))

vi.mock('next/navigation', () => ({
    useRouter: () => ({ push: vi.fn() }),
}))

afterEach(() => {
    vi.restoreAllMocks()
})

async function renderEdit(controller: FakeController, id: string) {
    const user = userEvent.setup()
    renderWithController(
        await AutomationPage({ params: Promise.resolve({ id }) }),
        controller
    )
    await openEditor(user)
    await screen.findByRole('group', { name: 'Trigger 1' })
    return user
}

const editButton = () => screen.getByRole('button', { name: 'Edit' })
const dialog = () => screen.getByRole('dialog', { name: 'Edit Automation' })

async function openEditor(user: UserEvent) {
    await user.click(await screen.findByRole('button', { name: 'Edit' }))
    return dialog()
}

async function editorClosed() {
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByRole('alertdialog')).toBeNull()
}

const button = (name: string) => screen.getByRole('button', { name })

async function discard(user: UserEvent) {
    const question = await screen.findByRole('alertdialog', {
        name: DISCARD_AUTOMATION_CHANGES_CONFIRMATION.title,
    })
    await user.click(within(question).getByRole('button', { name: 'Discard' }))
    await editorClosed()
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

        await editorClosed()
        expect(
            screen.getByRole('heading', { name: 'Weekday light' })
        ).toBeInTheDocument()
        await waitFor(() => expect(editButton()).toHaveFocus())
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

        await editorClosed()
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

        await editorClosed()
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
        await editorClosed()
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
        await editorClosed()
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
        await editorClosed()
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
        const user = await renderEdit(controller, created.id)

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

        await user.click(screen.getByRole('button', { name: 'Cancel' }))
        await editorClosed()
        expect(
            screen.getByText('This Automation was deleted')
        ).toBeInTheDocument()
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

        await editorClosed()
        expect(screen.queryByText(/since you opened it/)).toBeNull()
    })

    it('says so when it was already deleted', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        const user = userEvent.setup()
        renderWithController(
            await AutomationPage({
                params: Promise.resolve({ id: created.id }),
            }),
            controller
        )
        await screen.findByRole('button', { name: 'Edit' })
        vi.spyOn(controller.automations, 'get').mockImplementation(() => {
            throw new ApiError(AUTOMATION_ERROR_CODES.notFound, 'Gone', 404)
        })

        const editor = await openEditor(user)
        expect(
            await within(editor).findByText('This Automation was deleted')
        ).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    })

    it('keeps the draft through a click outside, and asks before Cancel drops it', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        const user = await renderEdit(controller, created.id)
        await user.type(screen.getByLabelText('Name'), ' (mine)')

        const overlay = document.querySelector('[data-slot="dialog-overlay"]')
        if (!overlay) throw new Error('The dialog has no overlay')
        await user.click(overlay)
        expect(dialog()).toBeInTheDocument()
        expect(screen.getByLabelText('Name')).toHaveValue(
            'Morning light (mine)'
        )

        await user.click(screen.getByRole('button', { name: 'Cancel' }))
        await discard(user)
        await waitFor(() => expect(editButton()).toHaveFocus())
        expect(controller.automations.get(created.id).name).toBe(
            'Morning light'
        )
        await openEditor(user)
        expect(await screen.findByLabelText('Name')).toHaveValue(
            'Morning light'
        )
    })

    it('can’t close while saving, and keeps the draft when the Controller refuses', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        let refuse = (_cause: Error) => {}
        vi.spyOn(
            FakeTransport.prototype,
            'updateAutomation'
        ).mockImplementation(
            () =>
                new Promise((_resolve, reject) => {
                    refuse = reject
                })
        )
        const user = await renderEdit(controller, created.id)
        await user.type(screen.getByLabelText('Name'), ' (mine)')
        await user.click(
            screen.getByRole('button', { name: 'Save Automation' })
        )
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
        await user.keyboard('{Escape}')
        await user.click(screen.getByRole('button', { name: 'Close' }))
        expect(dialog()).toBeInTheDocument()

        act(() => refuse(new Error('The Controller is busy.')))
        expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
            'Couldn’t save the Automation'
        )
        expect(screen.getByLabelText('Name')).toHaveValue(
            'Morning light (mine)'
        )
        await user.keyboard('{Escape}')
        await discard(user)
    })

    it.each([
        ['Escape', (user: UserEvent) => user.keyboard('{Escape}')],
        ['X', (user: UserEvent) => user.click(button('Close'))],
        ['Cancel', (user: UserEvent) => user.click(button('Cancel'))],
    ])('asks before %s discards changes, and can keep editing', async (_, close) => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        const user = await renderEdit(controller, created.id)
        await user.type(screen.getByLabelText('Name'), ' (mine)')

        await close(user)
        const question = await screen.findByRole('alertdialog', {
            name: DISCARD_AUTOMATION_CHANGES_CONFIRMATION.title,
        })
        await user.click(
            within(question).getByRole('button', { name: 'Keep editing' })
        )
        await waitFor(() =>
            expect(screen.queryByRole('alertdialog')).toBeNull()
        )
        expect(screen.getByLabelText('Name')).toHaveValue(
            'Morning light (mine)'
        )
        await waitFor(() =>
            expect(dialog()).toContainElement(
                document.activeElement as HTMLElement
            )
        )

        await close(user)
        await discard(user)
        await openEditor(user)
        await screen.findByLabelText('Name')
        await close(user)
        await editorClosed()
    })

    it('closes without asking when nothing differs from what was opened', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        const user = await renderEdit(controller, created.id)
        await user.type(screen.getByLabelText('Name'), '!{Backspace}')
        await user.keyboard('{Escape}')
        await editorClosed()

        await openEditor(user)
        await user.type(await screen.findByLabelText('Name'), ' (mine)')
        act(() => {
            controller.automations.update(created.id, {
                ...MORNING_LIGHT,
                name: 'Their light',
            })
        })
        await user.click(
            await screen.findByRole('button', { name: 'Load their version' })
        )
        await waitFor(() =>
            expect(screen.getByLabelText('Name')).toHaveValue('Their light')
        )
        await user.keyboard('{Escape}')
        await editorClosed()
    })
})
