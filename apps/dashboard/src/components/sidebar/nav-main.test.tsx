import { SidebarProvider } from '@nemu/ui/components/sidebar'
import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NavMain } from './nav-main'

let pathname = '/system'

vi.mock('next/navigation', () => ({
    usePathname: () => pathname,
}))

function renderNav() {
    render(
        <SidebarProvider>
            <NavMain />
        </SidebarProvider>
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

    it('links every Membership to the System page beside the other top-level pages', () => {
        pathname = '/system'
        renderNav()

        const links = screen.getAllByRole('link')
        expect(links.map((link) => link.textContent)).toEqual([
            'Home',
            'Devices',
            'Rooms',
            'Energy',
            'System',
        ])
        const system = screen.getByRole('link', { name: 'System' })
        expect(system).toHaveAttribute('href', '/system')
        expect(activeLinks()).toEqual(['System'])
    })

    it.each([
        ['/system/services/zigbee/log', 'System'],
        ['/devices/abc123', 'Devices'],
        ['/', 'Home'],
    ])('highlights only its section on %s', (path, section) => {
        pathname = path
        renderNav()

        expect(activeLinks()).toEqual([section])
    })

    it('does not highlight a section for a path that only shares its prefix', () => {
        pathname = '/systems'
        renderNav()

        expect(activeLinks()).toEqual([])
    })
})
