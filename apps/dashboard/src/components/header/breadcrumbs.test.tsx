import { act, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    automationHome,
    MORNING_LIGHT,
} from '~/components/automations/test-home'
import { renderWithController } from '~/test/render-with-controller'
import { DashboardBreadcrumbs } from './breadcrumbs'

let pathname = '/'
vi.mock('next/navigation', () => ({
    usePathname: () => pathname,
}))

beforeEach(() => {
    pathname = '/'
})

describe('Breadcrumbs', () => {
    it('names an Automation instead of showing its id', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        pathname = `/automations/${created.id}/edit`
        renderWithController(<DashboardBreadcrumbs />, controller)

        expect(
            await screen.findByRole('link', { name: 'Morning light' })
        ).toHaveAttribute('href', `/automations/${created.id}`)
        expect(screen.getByRole('link', { name: 'Automations' })).toBeTruthy()
        expect(screen.getByText('Edit')).toBeTruthy()
        expect(screen.queryByText(new RegExp(created.id, 'i'))).toBeNull()
    })

    it('follows a rename', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        pathname = `/automations/${created.id}`
        renderWithController(<DashboardBreadcrumbs />, controller)
        expect(await screen.findByText('Morning light')).toBeTruthy()

        act(() => {
            controller.automations.update(created.id, {
                ...MORNING_LIGHT,
                name: 'Weekday light',
            })
        })

        expect(await screen.findByText('Weekday light')).toBeTruthy()
    })

    it('reads the name again when Home events were missed', async () => {
        const controller = automationHome()
        const created = controller.automations.create(MORNING_LIGHT)
        pathname = `/automations/${created.id}`
        renderWithController(<DashboardBreadcrumbs />, controller)
        expect(await screen.findByText('Morning light')).toBeTruthy()

        act(() => {
            controller.automations.losePushes(() =>
                controller.automations.update(created.id, {
                    ...MORNING_LIGHT,
                    name: 'Weekday light',
                })
            )
        })

        expect(await screen.findByText('Weekday light')).toBeTruthy()
    })
})
