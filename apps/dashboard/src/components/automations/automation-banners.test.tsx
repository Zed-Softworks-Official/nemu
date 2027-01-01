import type { FakeController } from '@nemu/controller/testing'
import type { AutomationRun } from '@nemu/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithController } from '~/test/render-with-controller'
import { AutomationBanners } from './automation-banners'
import {
    automationHome,
    DOOR_OPEN,
    HEATER_PLUG_ID,
    MORNING_LIGHT,
} from './test-home'

afterEach(() => {
    localStorage.clear()
})

const SKIPPED_AT = '2026-06-01T10:00:00.000Z'

function troubledHome(options: Parameters<typeof automationHome>[0] = {}) {
    const controller = automationHome({ timezone: 'Asia/Tokyo', ...options })
    const morning = controller.automations.create(MORNING_LIGHT)
    const door = controller.automations.create(DOOR_OPEN)
    controller.automations.actionOutcome = () => ({
        outcome: 'failed',
        errorCode: 'unavailable',
    })
    controller.automations.runNow(morning.id)
    controller.automations.recordRun(skippedRun(door.id, SKIPPED_AT))
    controller.automations.markNeedsAttention(door.id, {
        reason: 'deviceRemoved',
        devices: [{ deviceId: HEATER_PLUG_ID, deviceName: 'Old Heater' }],
    })
    controller.automations.schedulesPaused = {
        since: '2026-06-01T09:30:00.000Z',
    }
    return { controller, morning, door }
}

function skippedRun(automationId: string, at: string): AutomationRun {
    return {
        id: crypto.randomUUID(),
        automationId,
        startedBy: {
            kind: 'trigger',
            triggerId: crypto.randomUUID(),
            triggerKind: 'state',
        },
        chainDepth: 0,
        dueAt: at,
        ranAt: null,
        result: 'skipped',
        skipReason: 'rateCap',
        outcome: null,
        actions: [],
        finishedAt: at,
    }
}

function renderBanners(controller: FakeController) {
    return renderWithController(<AutomationBanners />, controller)
}

const banner = (title: string | RegExp) =>
    screen.findByRole('status', { name: title })

async function dismiss(title: string) {
    fireEvent.click(screen.getByRole('button', { name: `Dismiss: ${title}` }))
    const dialog = await screen.findByRole('alertdialog', {
        name: `Dismiss “${title}”?`,
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss' }))
}

describe('Automation banners', () => {
    it('shows a Member failed and skipped runs and Automations needing attention, each linking to it', async () => {
        const { controller, morning, door } = troubledHome()

        renderBanners(controller)

        const failed = await banner('Morning light failed')
        expect(failed).toHaveTextContent(
            /Its last run failed on .+: none of its Devices did what it asked\./
        )
        expect(
            failed.querySelector(`a[href="/automations/${morning.id}"]`)
        ).not.toBeNull()
        const skipped = await banner('Door opens was skipped')
        expect(skipped).toHaveTextContent(
            /^Door opens was skippedIts last run on Jun 1, 2026, 7:00\sPM was skipped because it ran more than 10 times in a minute\./
        )
        expect(
            skipped.querySelector(`a[href="/automations/${door.id}"]`)
        ).not.toBeNull()
        const needs = await banner('Door opens needs attention')
        expect(needs).toHaveTextContent('Old Heater was removed.')
        expect(
            needs.querySelector(`a[href="/automations/${door.id}"]`)
        ).not.toBeNull()
        expect(
            screen.queryByRole('status', { name: /Schedules are paused/ })
        ).toBeNull()
    })

    it('tells an Owner that schedules are paused, and since when', async () => {
        const { controller } = troubledHome()
        controller.role = 'owner'

        renderBanners(controller)

        const paused = await banner('Schedules are paused')
        expect(paused).toHaveTextContent(
            'The Controller’s clock isn’t synchronized, so Automations won’t run on their schedules until it is.'
        )
        expect(paused).toHaveTextContent(/Paused since Jun 1, 2026, 6:30\sPM\./)
        expect(paused.querySelector('a')).toBeNull()
        expect(
            screen.queryByRole('button', { name: /Dismiss.*paused/i })
        ).toBeNull()
        expect(await banner('Morning light failed')).toBeInTheDocument()
    })

    it('shows the pause as soon as Core says schedules paused', async () => {
        const controller = automationHome()
        controller.automations.create(MORNING_LIGHT)
        controller.role = 'owner'
        renderBanners(controller)
        await waitFor(() =>
            expect(controller.automations.requests).toContainEqual({
                type: 'getAutomationAttention',
                via: 'lan',
            })
        )
        expect(screen.queryByRole('status')).toBeNull()

        controller.automations.schedulesPaused = { since: null }
        act(() => controller.emit({ type: 'automationAttentionChanged' }))

        const paused = await banner('Schedules are paused')
        expect(paused).not.toHaveTextContent(/Paused since/)
    })

    it('tells an Owner nothing is paused when no enabled Automation runs on a schedule', async () => {
        const controller = automationHome()
        controller.automations.create(DOOR_OPEN)
        controller.automations.create({ ...MORNING_LIGHT, enabled: false })
        controller.automations.schedulesPaused = { since: null }
        controller.role = 'owner'
        renderBanners(controller)
        await waitFor(() =>
            expect(controller.automations.requests).toContainEqual({
                type: 'getAutomationAttention',
                via: 'lan',
            })
        )
        await act(async () => {})

        expect(screen.queryByRole('status')).toBeNull()
    })

    it('shows times in the new Home timezone once it changes', async () => {
        const { controller } = troubledHome()
        renderBanners(controller)
        expect(await banner('Door opens was skipped')).toHaveTextContent(
            /7:00\sPM/
        )

        controller.automations.timezone = 'Europe/London'
        act(() => controller.emit({ type: 'homeTimezoneChanged' }))

        await waitFor(async () =>
            expect(await banner('Door opens was skipped')).toHaveTextContent(
                /Jun 1, 2026, 11:00\sAM/
            )
        )
    })

    it('clears a failed run once a later run succeeds', async () => {
        const { controller, morning } = troubledHome()
        renderBanners(controller)
        await banner('Morning light failed')

        controller.automations.actionOutcome = () => ({
            outcome: 'confirmed',
            errorCode: null,
        })
        act(() => {
            controller.automations.runNow(morning.id)
        })

        await waitFor(() =>
            expect(
                screen.queryByRole('status', { name: 'Morning light failed' })
            ).toBeNull()
        )
        expect(await banner('Door opens was skipped')).toBeInTheDocument()
    })

    it('reads the summary again when Home events were missed', async () => {
        const { controller, morning } = troubledHome()
        renderBanners(controller)
        await banner('Morning light failed')

        controller.automations.actionOutcome = () => ({
            outcome: 'confirmed',
            errorCode: null,
        })
        act(() => {
            controller.automations.losePushes(() =>
                controller.automations.runNow(morning.id)
            )
        })

        await waitFor(() =>
            expect(
                screen.queryByRole('status', { name: 'Morning light failed' })
            ).toBeNull()
        )
    })

    it('keeps a dismissed banner hidden for this viewer', async () => {
        const { controller } = troubledHome()
        const first = renderBanners(controller)
        await banner('Morning light failed')

        await dismiss('Morning light failed')

        expect(
            screen.queryByRole('status', { name: 'Morning light failed' })
        ).toBeNull()
        first.unmount()
        renderBanners(controller)
        expect(await banner('Door opens was skipped')).toBeInTheDocument()
        expect(
            screen.queryByRole('status', { name: 'Morning light failed' })
        ).toBeNull()
    })

    it('keeps a banner when the dismissal is cancelled', async () => {
        const { controller } = troubledHome()
        renderBanners(controller)
        await banner('Morning light failed')

        fireEvent.click(
            screen.getByRole('button', {
                name: 'Dismiss: Morning light failed',
            })
        )
        const dialog = await screen.findByRole('alertdialog', {
            name: 'Dismiss “Morning light failed”?',
        })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

        expect(await banner('Morning light failed')).toBeInTheDocument()
    })

    it('shows a needs-attention banner again when it happens again after a fix', async () => {
        const { controller, door } = troubledHome()
        renderBanners(controller)
        await banner('Door opens needs attention')
        await dismiss('Door opens needs attention')
        expect(
            screen.queryByRole('status', { name: 'Door opens needs attention' })
        ).toBeNull()

        act(() => {
            controller.automations.update(door.id, DOOR_OPEN)
        })
        await waitFor(() =>
            expect(controller.automations.requests).toContainEqual({
                type: 'getAutomationAttention',
                via: 'lan',
            })
        )
        await act(async () => {})
        act(() =>
            controller.automations.markNeedsAttention(door.id, {
                reason: 'deviceRemoved',
                devices: [
                    { deviceId: HEATER_PLUG_ID, deviceName: 'Old Heater' },
                ],
            })
        )

        expect(await banner('Door opens needs attention')).toHaveTextContent(
            'Old Heater was removed.'
        )
    })

    it('shows no banners on a Controller without Automations', async () => {
        const { controller } = troubledHome({ features: [] })
        controller.role = 'owner'

        const session = vi.spyOn(controller, 'session')

        renderBanners(controller)

        await waitFor(() => expect(session).toHaveBeenCalled())
        await act(async () => {})
        expect(screen.queryByRole('status')).toBeNull()
        expect(controller.automations.requests).toEqual([])
    })
})
