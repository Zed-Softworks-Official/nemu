import { SidebarProvider } from '@nemu/ui/components/sidebar'
import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { NavHomes } from './nav-homes'

const LAKE = `nemu_${'a'.repeat(32)}`
const CABIN = `nemu_${'b'.repeat(32)}`

const site = vi.hoisted(() => ({
    channel: 'stable' as 'stable' | 'canary',
    pathname: '/',
}))

vi.mock('next/navigation', () => ({
    usePathname: () => site.pathname,
}))

vi.mock('@nemu/cloud', () => ({
    api: { controllers: { listMine: 'controllers.listMine' } },
    useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
    useQuery: () => [
        { controllerId: LAKE, name: 'Lake House' },
        { controllerId: CABIN, name: 'Cabin' },
    ],
}))

vi.mock('~/lib/dashboard-channel', () => ({
    get DASHBOARD_CHANNEL() {
        return site.channel
    },
    get OTHER_DASHBOARD_URL() {
        return site.channel === 'stable'
            ? 'https://canary.nemu.test'
            : 'https://app.nemu.test'
    },
}))

function renderNav() {
    render(
        <SidebarProvider>
            <NavHomes />
        </SidebarProvider>
    )
}

describe('Home list in the sidebar', () => {
    beforeEach(() => {
        site.channel = 'stable'
        site.pathname = '/'
        localStorage.clear()
        localStorage.setItem('nemu.controller.id', LAKE)
        vi.stubGlobal('matchMedia', () => ({
            matches: false,
            addEventListener: () => {},
            removeEventListener: () => {},
        }))
    })

    afterEach(() => {
        vi.unstubAllGlobals()
    })

    it('on the Canary dashboard, lists the Canary Homes and links to the Stable dashboard', () => {
        site.channel = 'canary'

        renderNav()

        const lake = screen.getByRole('link', { name: 'Lake House' })
        expect(lake).toHaveAttribute('data-active', 'true')
        expect(screen.getByRole('link', { name: 'Cabin' })).toHaveAttribute(
            'href',
            `/handoff?controller=${CABIN}&path=%2F&switch=1`
        )
        expect(
            screen.getByRole('link', { name: 'app.nemu.test' })
        ).toHaveAttribute('href', 'https://app.nemu.test/?stay=1')
    })

    it('on the Stable dashboard, lists every Home and switches through its handoff page', () => {
        renderNav()

        expect(screen.getByText('Homes')).toBeInTheDocument()
        expect(
            screen.getByRole('link', { name: 'Lake House' })
        ).toHaveAttribute('data-active', 'true')
        const cabin = screen.getByRole('link', { name: 'Cabin' })
        expect(cabin).toHaveAttribute('data-active', 'false')
        expect(cabin).toHaveAttribute(
            'href',
            `/handoff?controller=${CABIN}&path=%2F&switch=1`
        )
        expect(screen.queryByText(/Your other Homes/)).not.toBeInTheDocument()
    })

    it('keeps the section the user is in when switching Homes', () => {
        site.pathname = '/energy'

        renderNav()

        expect(screen.getByRole('link', { name: 'Cabin' })).toHaveAttribute(
            'href',
            `/handoff?controller=${CABIN}&path=%2Fenergy&switch=1`
        )
    })

    it('opens a page of one Home’s own things at its section for another Home', () => {
        site.pathname = '/devices/light-1'

        renderNav()

        expect(screen.getByRole('link', { name: 'Cabin' })).toHaveAttribute(
            'href',
            `/handoff?controller=${CABIN}&path=%2Fdevices&switch=1`
        )
    })
})
