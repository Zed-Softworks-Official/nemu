import type { FakeController } from '@nemu/controller/testing'
import { screen, waitFor, within } from '@testing-library/react'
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
        expect(
            within(action).getByRole('option', {
                name: 'Heater Plug (removed)',
            })
        ).toBeInTheDocument()
        expect(
            screen.getByText("Action 1: Heater Plug can't be set.")
        ).toBeInTheDocument()

        await user.selectOptions(within(action).getByLabelText('Device'), [
            PORCH_LIGHT_ID,
        ])
        await user.click(within(action).getByLabelText('Set On/off'))
        await user.click(
            screen.getByRole('button', { name: 'Save Automation' })
        )

        await waitFor(() => expect(push).toHaveBeenCalled())
        expect(controller.automations.get(created.id).actions).toMatchObject([
            { deviceId: PORCH_LIGHT_ID, payload: { state: 'ON' } },
        ])
    })
})
