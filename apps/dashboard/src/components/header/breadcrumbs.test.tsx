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

    it('names the service on a Service log and links only to pages that exist', async () => {
        pathname = '/system/services/mqttBroker/log'
        renderWithController(<DashboardBreadcrumbs />, automationHome())

        expect(await screen.findByText('MQTT broker')).toBeTruthy()
        expect(screen.getByText('Log')).toBeTruthy()
        expect(screen.queryByText('Services')).toBeNull()
        expect(
            screen
                .getAllByRole('link')
                .map((link) => link.getAttribute('href'))
                .filter(Boolean)
        ).toEqual(['/', '/system'])
    })

    it('names the New Room page', async () => {
        pathname = '/rooms/new'
        renderWithController(<DashboardBreadcrumbs />, automationHome())

        expect(await screen.findByText('New Room')).toBeTruthy()
        expect(screen.getByRole('link', { name: 'Rooms' })).toHaveAttribute(
            'href',
            '/rooms'
        )
    })

    it('never shows a Device’s id', async () => {
        pathname = '/devices/00000000-0000-4000-8000-000000000001'
        renderWithController(<DashboardBreadcrumbs />, automationHome())

        expect(await screen.findByText('Device')).toBeTruthy()
        expect(screen.queryByText(/0000-4000/)).toBeNull()
    })
})
