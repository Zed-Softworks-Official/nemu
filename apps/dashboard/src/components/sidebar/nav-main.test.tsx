import { SidebarProvider } from '@nemu/ui/components/sidebar'
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NavMain } from './nav-main'

vi.mock('next/navigation', () => ({
    usePathname: () => '/system',
}))

describe('Main navigation', () => {
    afterEach(() => {
        vi.unstubAllGlobals()
    })

    it('links every Membership to the System page beside the other top-level pages', () => {
        vi.stubGlobal('matchMedia', () => ({
            matches: false,
            addEventListener: () => {},
            removeEventListener: () => {},
        }))
        render(
            <SidebarProvider>
                <NavMain />
            </SidebarProvider>
        )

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
        expect(system).toHaveAttribute('data-active', 'true')
    })
})
