import type { FakeController } from '@nemu/controller/testing'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    automationHome,
    DOOR_OPEN,
    HEATER_PLUG_ID,
    MORNING_LIGHT,
} from '~/components/automations/test-home'
import { Reconnect } from '~/test/reconnect'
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

afterEach(() => {
    vi.restoreAllMocks()
})

function browserIn(timezone: string) {
    const real = Intl.DateTimeFormat.prototype.resolvedOptions
    vi.spyOn(
        Intl.DateTimeFormat.prototype,
        'resolvedOptions'
    ).mockImplementation(function (this: Intl.DateTimeFormat) {
        return { ...real.call(this), timeZone: timezone }
    })
}

describe('Setting up schedules on first opening Automations (story 49)', () => {
    it("offers an Owner the browser's timezone and saves it only when they do", async () => {
        browserIn('Europe/Lisbon')
        const controller = automationHome({ timezone: null })
        controller.role = 'owner'

        await renderList(controller)

        const setup = await screen.findByRole('region', {
            name: 'Set up schedules',
        })
        fireEvent.click(
            await within(setup).findByRole('button', {
                name: 'Change timezone',
            })
        )
        const dialog = screen.getByRole('dialog', { name: 'Change timezone' })
        expect(within(dialog).getByLabelText('Home timezone')).toHaveValue(
            'Europe/Lisbon'
        )
        expect(controller.automations.timezone).toBeNull()

        fireEvent.click(
            within(dialog).getByRole('button', { name: 'Save timezone' })
        )
        await waitFor(() =>
            expect(controller.automations.timezone).toBe('Europe/Lisbon')
        )
        await waitFor(() =>
            expect(
                screen.queryByRole('region', { name: 'Set up schedules' })
            ).toBeNull()
        )
    })

    it('offers nothing to a Member', async () => {
        const member = automationHome({ timezone: null })
        await renderList(member)
        await screen.findByText('No Automations yet')
        expect(
            screen.queryByRole('region', { name: 'Set up schedules' })
        ).toBeNull()
    })

    it('offers nothing to an Owner once the Home has a timezone', async () => {
        const owner = automationHome()
        owner.role = 'owner'
        await renderList(owner)
        await screen.findByText('No Automations yet')
        expect(
            screen.queryByRole('region', { name: 'Set up schedules' })
        ).toBeNull()
    })
})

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
            within(morningRow).getByText(
                /^Last run .* · Ran on time, succeeded$/
            )
        ).toBeInTheDocument()

        const doorRow = row('Door opens')
        expect(
            within(doorRow).getByText(
                'When Front Door contact is open for 10 minutes'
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
                'Needs attention: Old Heater was removed. Edit the Automation to fix it.'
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
                'This Controller doesn’t run Automations yet. Update it to use them.'
            )
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('link', { name: 'New Automation' })
        ).toBeNull()
        expect(controller.automations.requests).toEqual([])
    })

    it('keeps the last known Automations while the Controller can’t be reached', async () => {
        const controller = automationHome()
        controller.automations.create(MORNING_LIGHT)
        renderWithController(
            <>
                <Reconnect />
                {await AutomationsPage()}
            </>,
            controller
        )
        await screen.findByRole('link', { name: /Morning light/ })

        controller.goOffline()
        fireEvent.click(screen.getByRole('button', { name: /^Reconnect/ }))

        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeInTheDocument()
        expect(
            screen.getByRole('link', { name: /Morning light/ })
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'New Automation' })
        ).toBeDisabled()

        controller.automations.create(DOOR_OPEN)
        controller.lanReachable = true
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

        expect(
            await screen.findByRole('link', { name: /Door opens/ })
        ).toBeInTheDocument()
        expect(screen.queryByText('Can’t reach the Controller')).toBeNull()
    })

    it('says the Controller can’t be reached when nothing was ever read', async () => {
        const controller = automationHome()
        controller.goOffline()
        await renderList(controller)

        expect(
            await screen.findByText(
                'Automations appear here once it can be reached.'
            )
        ).toBeInTheDocument()
    })
})
