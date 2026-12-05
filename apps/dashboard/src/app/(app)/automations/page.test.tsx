import type { FakeController } from '@nemu/controller/testing'
import { act, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
    automationHome,
    DOOR_OPEN,
    HEATER_PLUG_ID,
    MORNING_LIGHT,
} from '~/components/automations/test-home'
import { renderWithController } from '~/test/render-with-controller'
import AutomationsPage from './page'

vi.mock('@clerk/nextjs/server', () => ({
    auth: { protect: async () => ({}) },
}))

async function renderList(controller: FakeController) {
    renderWithController(await AutomationsPage(), controller)
}

function row(name: string): HTMLElement {
    return screen
        .getByRole('link', { name: new RegExp(name) })
        .closest('[data-automation-row]') as HTMLElement
}

describe.each([
    ['a Local link', true],
    ['the Relay', false],
])('Automations list over %s', (_path, lanReachable) => {
    it('lists every Automation with its triggers, state and last run', async () => {
        const controller = automationHome({ lanReachable })
        const morning = controller.automations.create(MORNING_LIGHT)
        controller.automations.create(DOOR_OPEN)
        controller.automations.runNow(morning.id)

        await renderList(controller)

        expect(
            await screen.findByRole('link', { name: /Morning light/ })
        ).toHaveAttribute('href', `/automations/${morning.id}`)
        const morningRow = row('Morning light')
        expect(
            within(morningRow).getByText('At 07:00 on Mon, Tue, Wed, Thu, Fri')
        ).toBeInTheDocument()
        expect(within(morningRow).getByText('On')).toBeInTheDocument()
        expect(
            within(morningRow).getByText(/Ran on time, succeeded/)
        ).toBeInTheDocument()

        const doorRow = row('Door opens')
        expect(
            within(doorRow).getByText(
                'When Front Door contact is false for 10 minutes'
            )
        ).toBeInTheDocument()
        expect(within(doorRow).getByText('Off')).toBeInTheDocument()
        expect(within(doorRow).getByText('Never run')).toBeInTheDocument()
    })
})

describe('Automations list', () => {
    it('says why an Automation needs attention', async () => {
        const controller = automationHome()
        const door = controller.automations.create(DOOR_OPEN)
        controller.automations.markNeedsAttention(door.id, {
            reason: 'deviceRemoved',
            devices: [
                {
                    deviceId: HEATER_PLUG_ID,
                    deviceName: 'Old Heater',
                },
            ],
        })

        await renderList(controller)

        expect(
            await screen.findByText(
                'Needs attention: Old Heater was removed. Edit it to fix.'
            )
        ).toBeInTheDocument()
    })

    it('shows a new Automation from another client without a reload', async () => {
        const controller = automationHome()
        await renderList(controller)
        expect(
            await screen.findByText('No Automations yet')
        ).toBeInTheDocument()

        act(() => {
            controller.automations.create(MORNING_LIGHT)
        })

        expect(
            await screen.findByRole('link', { name: /Morning light/ })
        ).toBeInTheDocument()
    })

    it('reads the list again when Core says it missed pushes (NEM-440)', async () => {
        const controller = automationHome()
        await renderList(controller)
        expect(
            await screen.findByText('No Automations yet')
        ).toBeInTheDocument()

        act(() => {
            controller.automations.losePushes(() =>
                controller.automations.create(MORNING_LIGHT)
            )
        })

        expect(
            await screen.findByRole('link', { name: /Morning light/ })
        ).toBeInTheDocument()
    })

    it('explains the Home limit instead of offering a new Automation', async () => {
        const controller = automationHome()
        for (let index = 0; index < 200; index++) {
            controller.automations.create({
                ...MORNING_LIGHT,
                name: `Automation ${index}`,
            })
        }

        await renderList(controller)

        expect(
            await screen.findByText(
                'This Home has 200 Automations, the most it can have. Delete one to add another.'
            )
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('link', { name: 'New Automation' })
        ).toBeNull()
    })

    it('is hidden on a Controller without Automations', async () => {
        const controller = automationHome({ features: [] })
        await renderList(controller)

        expect(
            await screen.findByText(
                "This Controller doesn't run Automations yet. Update it to use them."
            )
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('link', { name: 'New Automation' })
        ).toBeNull()
        expect(controller.automations.requests).toEqual([])
    })
})
