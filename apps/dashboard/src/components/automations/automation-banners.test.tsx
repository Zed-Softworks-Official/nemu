import type { FakeController } from '@nemu/controller/testing'
import type { AutomationRun } from '@nemu/protocol'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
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

/** A Home whose Morning light failed and whose Door opens was skipped. */
function troubledHome(options: Parameters<typeof automationHome>[0] = {}) {
    const controller = automationHome(options)
    const morning = controller.automations.create(MORNING_LIGHT)
    const door = controller.automations.create(DOOR_OPEN)
    controller.automations.actionOutcome = () => ({
        outcome: 'failed',
        errorCode: 'unavailable',
    })
    controller.automations.runNow(morning.id)
    controller.automations.recordRun(skippedRun(door.id))
    controller.automations.markNeedsAttention(door.id, {
        reason: 'deviceRemoved',
        devices: [{ deviceId: HEATER_PLUG_ID, deviceName: 'Old Heater' }],
    })
    controller.automations.schedulesPaused = {
        since: '2026-06-01T09:30:00.000Z',
    }
    return { controller, morning, door }
}

function skippedRun(automationId: string): AutomationRun {
    const at = new Date().toISOString()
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
    screen.findByRole('alert', { name: title })

describe('Automation banners', () => {
    it('shows a Member failed and skipped runs and Automations needing attention, each linking to it', async () => {
        const { controller, morning, door } = troubledHome()

        renderBanners(controller)

        const failed = await banner('Morning light failed')
        expect(failed).toHaveTextContent(
            'Its last run failed: none of its Devices did what it asked.'
        )
        expect(
            failed.querySelector(`a[href="/automations/${morning.id}"]`)
        ).not.toBeNull()
        const skipped = await banner('Door opens was skipped')
        expect(skipped).toHaveTextContent(
            'Its last run was skipped because it ran more than 10 times in a minute.'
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
            screen.queryByRole('alert', { name: /Schedules are paused/ })
        ).toBeNull()
    })

    it('tells an Owner that schedules are paused, and since when', async () => {
        const { controller } = troubledHome()
        controller.role = 'owner'

        renderBanners(controller)

        const paused = await banner('Schedules are paused')
        expect(paused).toHaveTextContent(
            "The Controller's clock isn't synchronized, so Automations won't run on their schedules until it is."
        )
        expect(paused).toHaveTextContent(/Paused since .*2026/)
        expect(paused.querySelector('a')).toBeNull()
        expect(
            screen.queryByRole('button', { name: /Dismiss.*paused/i })
        ).toBeNull()
        expect(await banner('Morning light failed')).toBeInTheDocument()
    })

    it('shows the pause as soon as Core says schedules paused', async () => {
        const controller = automationHome({ timezone: null })
        controller.role = 'owner'
        renderBanners(controller)
        await waitFor(() =>
            expect(controller.automations.requests).toContainEqual({
                type: 'getAutomationAttention',
                via: 'lan',
            })
        )
        expect(screen.queryByRole('alert')).toBeNull()

        controller.automations.schedulesPaused = { since: null }
        act(() => controller.emit({ type: 'automationAttentionChanged' }))

        const paused = await banner('Schedules are paused')
        expect(paused).not.toHaveTextContent(/Paused since/)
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
                screen.queryByRole('alert', { name: 'Morning light failed' })
            ).toBeNull()
        )
        expect(await banner('Door opens was skipped')).toBeInTheDocument()
    })

    it('keeps a dismissed banner hidden for this viewer', async () => {
        const { controller } = troubledHome()
        const first = renderBanners(controller)
        await banner('Morning light failed')

        fireEvent.click(
            screen.getByRole('button', {
                name: 'Dismiss: Morning light failed',
            })
        )

        expect(
            screen.queryByRole('alert', { name: 'Morning light failed' })
        ).toBeNull()
        first.unmount()
        renderBanners(controller)
        expect(await banner('Door opens was skipped')).toBeInTheDocument()
        expect(
            screen.queryByRole('alert', { name: 'Morning light failed' })
        ).toBeNull()
    })

    it('shows no banners on a Controller without Automations', async () => {
        const { controller } = troubledHome({ features: [] })
        controller.role = 'owner'

        const session = vi.spyOn(controller, 'session')

        renderBanners(controller)

        await waitFor(() => expect(session).toHaveBeenCalled())
        await act(async () => {})
        expect(screen.queryByRole('alert')).toBeNull()
        expect(controller.automations.requests).toEqual([])
    })
})
