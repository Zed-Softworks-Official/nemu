import { SidebarProvider } from '@nemu/ui/components/sidebar'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HomeSwitcher } from './home-switcher'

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

async function openSwitcher() {
    render(
        <SidebarProvider>
            <HomeSwitcher />
        </SidebarProvider>
    )
    await userEvent.click(screen.getByRole('button', { name: /Lake House/ }))
}

describe('Home switcher in the sidebar', () => {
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

    it('names the active Home and lists every Home, switching through its handoff page', async () => {
        await openSwitcher()

        expect(
            screen.getByRole('menuitem', { name: /Lake House/ })
        ).toHaveAttribute('aria-current', 'true')
        const cabin = screen.getByRole('menuitem', { name: /Cabin/ })
        expect(cabin).not.toHaveAttribute('aria-current')
        expect(cabin).toHaveAttribute(
            'href',
            `/handoff?controller=${CABIN}&path=%2F&switch=1`
        )
    })

    it('on the Stable dashboard, links to the Canary dashboard', async () => {
        await openSwitcher()

        expect(
            screen.getByText('Homes', {
                selector: '[data-slot=dropdown-menu-label]',
            })
        ).toBeInTheDocument()
        expect(
            screen.getByRole('menuitem', { name: /canary\.nemu\.test/ })
        ).toHaveAttribute('href', 'https://canary.nemu.test/?stay=1')
    })

    it('on the Canary dashboard, lists the Canary Homes and links to the Stable dashboard', async () => {
        site.channel = 'canary'

        await openSwitcher()

        expect(screen.getByText('Canary Homes')).toBeInTheDocument()
        expect(
            screen.getByRole('menuitem', { name: /app\.nemu\.test/ })
        ).toHaveAttribute('href', 'https://app.nemu.test/?stay=1')
    })

    it('keeps the section the user is in when switching Homes', async () => {
        site.pathname = '/energy'

        await openSwitcher()

        expect(screen.getByRole('menuitem', { name: /Cabin/ })).toHaveAttribute(
            'href',
            `/handoff?controller=${CABIN}&path=%2Fenergy&switch=1`
        )
    })

    it('opens a page of one Home’s own things at its section for another Home', async () => {
        site.pathname = '/devices/light-1'

        await openSwitcher()

        expect(screen.getByRole('menuitem', { name: /Cabin/ })).toHaveAttribute(
            'href',
            `/handoff?controller=${CABIN}&path=%2Fdevices&switch=1`
        )
    })
})
