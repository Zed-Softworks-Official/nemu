import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import NoHomesPage from './page'

const site = vi.hoisted(() => ({ channel: 'stable' as 'stable' | 'canary' }))

vi.mock('next/navigation', () => ({
    useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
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

beforeEach(() => {
    site.channel = 'stable'
})

describe('No Homes', () => {
    it('on the Canary dashboard, explains it shows only Canary Homes and links to the Stable one', () => {
        site.channel = 'canary'

        render(<NoHomesPage />)

        expect(
            screen.getByText(/only Homes on the Canary Release channel/)
        ).toBeInTheDocument()
        expect(
            screen.getByRole('link', { name: 'app.nemu.test' })
        ).toHaveAttribute('href', 'https://app.nemu.test/?stay=1')
    })

    it('on the Stable dashboard, links to no other dashboard', () => {
        render(<NoHomesPage />)

        expect(
            screen.getByRole('heading', {
                name: "Couldn't find any paired homes",
            })
        ).toBeInTheDocument()
        expect(screen.queryByRole('link')).not.toBeInTheDocument()
    })
})
