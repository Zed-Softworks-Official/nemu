import type { FakeController } from '@nemu/controller/testing'
import type { AutomationRun } from '@nemu/protocol'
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
import AutomationPage from './page'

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

function morningHome(options: { lanReachable?: boolean } = {}) {
    const controller = automationHome(options)
    const automation = controller.automations.create({
        ...MORNING_LIGHT,
        conditions: [{ kind: 'weekdays', weekdays: ['mon', 'tue'] }],
        actions: [
            ...MORNING_LIGHT.actions,
            { deviceId: HEATER_PLUG_ID, payload: { state: 'OFF' } },
        ],
    })
    return { controller, automationId: automation.id }
}

async function renderDetails(controller: FakeController, id: string) {
    renderWithController(
        await AutomationPage({ params: Promise.resolve({ id }) }),
        controller
    )
    await screen.findByRole('heading', { name: 'Morning light' })
}

function history(): HTMLElement {
    return screen.getByRole('list', { name: 'Run history' })
}

function scriptedRun(
    automationId: string,
    run: Partial<AutomationRun>
): AutomationRun {
    return {
        id: crypto.randomUUID(),
        automationId,
        startedBy: {
            kind: 'trigger',
            triggerId: crypto.randomUUID(),
            triggerKind: 'time',
        },
        chainDepth: 0,
        dueAt: '2026-12-04T12:00:00Z',
        ranAt: null,
        result: 'skipped',
        skipReason: 'missed',
        outcome: null,
        actions: [],
        finishedAt: '2026-12-04T12:00:00Z',
        ...run,
    }
}

describe.each([
    ['a Local link', true],
    ['the Relay', false],
])('An Automation over %s', (_path, lanReachable) => {
    it('shows its parts and who made it', async () => {
        const { controller, automationId } = morningHome({ lanReachable })
        await renderDetails(controller, automationId)

        expect(
            screen.getByText('At 07:00 on Mon, Tue, Wed, Thu, Fri')
        ).toBeInTheDocument()
        expect(screen.getByText('On Mon, Tue')).toBeInTheDocument()
        expect(
            screen.getByText('Set Porch Light on/off to on')
        ).toBeInTheDocument()
        expect(
            screen.getByText('Set Heater Plug on/off to off')
        ).toBeInTheDocument()
        expect(screen.getByText('Created by Fake Account')).toBeInTheDocument()
        expect(
            screen.getByText('Last edited by Fake Account')
        ).toBeInTheDocument()
    })

    it('shows values in words, and numbers with their units', async () => {
        const controller = automationHome({ lanReachable })
        const automation = controller.automations.create({
            ...DOOR_OPEN,
            name: 'Morning light',
            conditions: [
                {
                    kind: 'state',
                    deviceId: HEATER_PLUG_ID,
                    field: 'power',
                    match: { kind: 'below', threshold: 100 },
                },
            ],
        })
        await renderDetails(controller, automation.id)

        expect(
            screen.getByText('When Front Door contact is open for 10 minutes')
        ).toBeInTheDocument()
        expect(
            await screen.findByText('Heater Plug power is below 100 W')
        ).toBeInTheDocument()
    })

    it('runs now and shows each action’s Command outcome', async () => {
        const { controller, automationId } = morningHome({ lanReachable })
        controller.automations.actionOutcome = ({ deviceId }) =>
            deviceId === HEATER_PLUG_ID
                ? { outcome: 'failed', errorCode: 'unavailable' }
                : { outcome: 'confirmed', errorCode: null }
        const user = userEvent.setup()
        await renderDetails(controller, automationId)
        expect(await screen.findByText('No runs yet.')).toBeInTheDocument()

        await user.click(screen.getByRole('button', { name: 'Run now' }))

        const run = await within(history()).findByRole('listitem')
        expect(
            within(run).getByText(/Run now by Fake Account/)
        ).toBeInTheDocument()
        expect(
            within(run).getByText('Ran on time, partly failed')
        ).toBeInTheDocument()
        expect(
            within(run).getByText('Porch Light: Confirmed')
        ).toBeInTheDocument()
        expect(
            within(run).getByText('Heater Plug: Failed (unavailable)')
        ).toBeInTheDocument()
        expect(controller.automations.commands.map((c) => c.deviceId)).toEqual([
            PORCH_LIGHT_ID,
            HEATER_PLUG_ID,
        ])
    })

    it('turns off and on again', async () => {
        const { controller, automationId } = morningHome({ lanReachable })
        const user = userEvent.setup()
        await renderDetails(controller, automationId)

        const toggle = screen.getByRole('switch', { name: 'Enabled' })
        expect(toggle).toBeChecked()
        await user.click(toggle)
        await waitFor(() =>
            expect(controller.automations.get(automationId).enabled).toBe(false)
        )
        expect(toggle).not.toBeChecked()

        await user.click(toggle)
        await waitFor(() =>
            expect(controller.automations.get(automationId).enabled).toBe(true)
        )
    })

    it('deletes only after confirming', async () => {
        const { controller, automationId } = morningHome({ lanReachable })
        const user = userEvent.setup()
        await renderDetails(controller, automationId)

        await user.click(
            screen.getByRole('button', { name: 'Delete Automation' })
        )
        const dialog = await screen.findByRole('alertdialog', {
            name: 'Delete Morning light?',
        })
        await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
        expect(controller.automations.list()).toHaveLength(1)

        await user.click(
            screen.getByRole('button', { name: 'Delete Automation' })
        )
        await user.click(
            within(
                await screen.findByRole('alertdialog', {
                    name: 'Delete Morning light?',
                })
            ).getByRole('button', { name: 'Delete' })
        )

        await waitFor(() => expect(push).toHaveBeenCalledWith('/automations'))
        expect(controller.automations.list()).toEqual([])
    })
})

describe('An Automation that couldn’t be read again', () => {
    it('keeps its last values with the controls off, until a read works', async () => {
        const { controller, automationId } = morningHome()
        await renderDetails(controller, automationId)
        const read = vi
            .spyOn(controller.automations, 'get')
            .mockImplementation(() => {
                throw new Error('The Controller didn’t answer.')
            })
        act(() => controller.emit({ type: 'homeEventsMissed' }))

        expect(
            await screen.findByText('Couldn’t refresh this Automation')
        ).toBeInTheDocument()
        expect(screen.getByRole('switch', { name: 'Enabled' })).toBeDisabled()
        expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled()

        read.mockRestore()
        await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
        await waitFor(() =>
            expect(
                screen.getByRole('switch', { name: 'Enabled' })
            ).toBeEnabled()
        )
    })
})

describe('An Automation the Controller refuses to act on', () => {
    it.each([
        ['Run now', 'runNow', 'Couldn’t run the Automation'],
        ['Delete Automation', 'delete', 'Couldn’t delete the Automation'],
    ] as const)('names what %s couldn’t do', async (button, method, title) => {
        const { controller, automationId } = morningHome()
        const user = userEvent.setup()
        await renderDetails(controller, automationId)
        vi.spyOn(controller.automations, method).mockImplementation(() => {
            throw new Error('The Controller refused.')
        })

        await user.click(screen.getByRole('button', { name: button }))
        const dialog = screen.queryByRole('alertdialog')
        if (dialog) {
            await user.click(
                within(dialog).getByRole('button', { name: 'Delete' })
            )
        }

        const notice = await screen.findByRole('alert')
        expect(within(notice).getByText(title)).toBeInTheDocument()
        expect(
            within(notice).getByText('The Controller refused.')
        ).toBeInTheDocument()
        expect(push).not.toHaveBeenCalled()
    })
})

describe('An Automation’s run history', () => {
    it('says when it couldn’t be read, apart from the Automation', async () => {
        const { controller, automationId } = morningHome()
        const read = vi
            .spyOn(controller.automations, 'listRuns')
            .mockImplementation(() => {
                throw new Error('The Controller didn’t answer.')
            })
        await renderDetails(controller, automationId)

        expect(
            await screen.findByText('Couldn’t load the run history')
        ).toBeInTheDocument()
        expect(screen.getByRole('switch', { name: 'Enabled' })).toBeEnabled()
        expect(screen.queryByText('No runs yet.')).toBeNull()

        read.mockRestore()
        await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
        expect(await screen.findByText('No runs yet.')).toBeInTheDocument()
    })

    it('says what started each run, when, and why it was skipped, in the Home timezone', async () => {
        const { controller, automationId } = morningHome()
        controller.automations.timezone = 'America/New_York'
        controller.automations.recordRun(
            scriptedRun(automationId, { dueAt: '2026-12-04T12:00:00Z' })
        )
        controller.automations.recordRun(
            scriptedRun(automationId, {
                dueAt: '2026-12-04T13:00:00Z',
                ranAt: '2026-12-04T13:05:00Z',
                result: 'late',
                skipReason: null,
                outcome: 'succeeded',
                finishedAt: '2026-12-04T13:05:01Z',
                actions: [
                    {
                        position: 0,
                        deviceId: PORCH_LIGHT_ID,
                        deviceName: 'Porch Light',
                        commandId: 'automation:x',
                        outcome: 'confirmed',
                        errorCode: null,
                    },
                ],
            })
        )
        await renderDetails(controller, automationId)

        const [late, skipped] = await within(history()).findAllByRole(
            'listitem'
        )
        expect(
            within(late as HTMLElement).getByText(/8:05/)
        ).toBeInTheDocument()
        expect(
            within(late as HTMLElement).getByText('Ran late, succeeded')
        ).toBeInTheDocument()
        expect(
            within(skipped as HTMLElement).getByText(
                /7:00.*Started by a time trigger/
            )
        ).toBeInTheDocument()
        expect(
            within(skipped as HTMLElement).getByText(
                'Skipped: it was due more than 15 minutes before the Controller could run it'
            )
        ).toBeInTheDocument()
    })

    it('loads older runs a page at a time', async () => {
        const { controller, automationId } = morningHome()
        for (let index = 0; index < 12; index++) {
            controller.automations.runNow(automationId)
        }
        const user = userEvent.setup()
        await renderDetails(controller, automationId)

        expect(await within(history()).findAllByRole('listitem')).toHaveLength(
            10
        )
        await user.click(
            screen.getByRole('button', { name: 'Show older runs' })
        )
        await waitFor(() =>
            expect(within(history()).getAllByRole('listitem')).toHaveLength(12)
        )
        expect(
            screen.queryByRole('button', { name: 'Show older runs' })
        ).toBeNull()
    })

    it('shows runs and changes from elsewhere as they happen', async () => {
        const { controller, automationId } = morningHome()
        await renderDetails(controller, automationId)
        expect(await screen.findByText('No runs yet.')).toBeInTheDocument()

        act(() => {
            controller.automations.runNow(automationId)
            controller.automations.setEnabled(automationId, false)
        })

        expect(
            await within(history()).findByText(/Run now by Fake Account/)
        ).toBeInTheDocument()
        await waitFor(() =>
            expect(
                screen.getByRole('switch', { name: 'Enabled' })
            ).not.toBeChecked()
        )
    })

    it('reads everything again when Core says it missed pushes (NEM-440)', async () => {
        const { controller, automationId } = morningHome()
        await renderDetails(controller, automationId)
        expect(await screen.findByText('No runs yet.')).toBeInTheDocument()

        act(() =>
            controller.automations.losePushes(() => {
                controller.automations.timezone = 'America/New_York'
                controller.automations.recordRun(
                    scriptedRun(automationId, { dueAt: '2026-12-04T12:00:00Z' })
                )
                controller.automations.setEnabled(automationId, false)
            })
        )

        expect(
            await within(history()).findByText(
                /7:00.*Started by a time trigger/
            )
        ).toBeInTheDocument()
        await waitFor(() =>
            expect(
                screen.getByRole('switch', { name: 'Enabled' })
            ).not.toBeChecked()
        )
    })

    it('says so when someone else deletes it', async () => {
        const { controller, automationId } = morningHome()
        await renderDetails(controller, automationId)

        act(() => controller.automations.delete(automationId))

        expect(
            await screen.findByText('This Automation was deleted')
        ).toBeInTheDocument()
    })
})
