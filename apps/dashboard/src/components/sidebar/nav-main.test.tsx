import { useControllerFeature } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import { SidebarProvider } from '@nemu/ui/components/sidebar'
import { screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { NavMain } from './nav-main'

let pathname = '/system'

vi.mock('next/navigation', () => ({
    usePathname: () => pathname,
}))

function FeaturesRead() {
    return useControllerFeature('automations') === null ? null : (
        <p>Features read</p>
    )
}

function renderNav(features?: string[], role?: 'owner' | 'member') {
    renderWithController(
        <SidebarProvider>
            <NavMain />
            <FeaturesRead />
        </SidebarProvider>,
        new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
            ...(features ? { features } : {}),
            ...(role ? { role } : {}),
        })
    )
}

function activeLinks() {
    return screen
        .getAllByRole('link')
        .filter((link) => link.getAttribute('data-active') === 'true')
        .map((link) => link.textContent)
}

describe('Main navigation', () => {
    beforeEach(() => {
        vi.stubGlobal('matchMedia', () => ({
            matches: false,
            addEventListener: () => {},
            removeEventListener: () => {},
        }))
    })

    afterEach(() => {
        vi.unstubAllGlobals()
    })

    it('links every Membership to the System page beside the other top-level pages', async () => {
        pathname = '/system'
        renderNav()

        await screen.findByRole('link', { name: 'Automations' })
        const links = screen.getAllByRole('link')
        expect(links.map((link) => link.textContent)).toEqual([
            'Home',
            'Devices',
            'Rooms',
            'Automations',
            'Energy',
            'System',
            'Settings',
        ])
        const system = screen.getByRole('link', { name: 'System' })
        expect(system).toHaveAttribute('href', '/system')
        expect(activeLinks()).toEqual(['System'])
    })

    it('keeps running the Controller apart from everyday pages', async () => {
        pathname = '/'
        renderNav(undefined, 'owner')

        await screen.findByRole('link', { name: 'Backups' })
        const controller = screen.getByRole('list', { name: 'Controller' })
        expect(
            within(controller)
                .getAllByRole('link')
                .map((link) => link.textContent)
        ).toEqual(['Backups', 'System', 'Settings'])
    })

    it('links Owners to the Backups page and hides it from Members', async () => {
        pathname = '/backups'
        renderNav(undefined, 'owner')

        const backups = await screen.findByRole('link', { name: 'Backups' })
        expect(backups).toHaveAttribute('href', '/backups')
        expect(activeLinks()).toEqual(['Backups'])
    })

    it('shows a Member no Backups link', async () => {
        pathname = '/system'
        renderNav(undefined, 'member')

        await screen.findByText('Features read')
        expect(screen.queryByRole('link', { name: 'Backups' })).toBeNull()
    })

    it.each([
        ['/system/services/zigbee/log', 'System'],
        ['/devices/abc123', 'Devices'],
        ['/', 'Home'],
        ['/settings', 'Settings'],
    ])('highlights only its section on %s', (path, section) => {
        pathname = path
        renderNav()

        expect(activeLinks()).toEqual([section])
    })

    it('hides Automations from a Controller that does not announce them', async () => {
        pathname = '/'
        renderNav([])

        await screen.findByText('Features read')
        expect(screen.queryByRole('link', { name: 'Automations' })).toBeNull()
    })

    it('highlights Automations on an Automation page', async () => {
        pathname = '/automations/abc/edit'
        renderNav()

        await screen.findByRole('link', { name: 'Automations' })
        expect(activeLinks()).toEqual(['Automations'])
    })

    it('does not highlight a section for a path that only shares its prefix', () => {
        pathname = '/systems'
        renderNav()

        expect(activeLinks()).toEqual([])
    })
})
