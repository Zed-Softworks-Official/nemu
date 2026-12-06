import { FakeCloud, FakeController } from '@nemu/controller/testing'
import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { CloudBackupBanner } from './cloud-backup-banner'

const nav = vi.hoisted(() => ({ pathname: '/' }))

vi.mock('next/navigation', () => ({
    usePathname: () => nav.pathname,
}))

function home(role: 'owner' | 'member', nights: number) {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        role,
        cloud: new FakeCloud({ plan: 'supporter' }),
    })
    controller.cloudBackup.enabled = true
    controller.cloudBackupNightsWithoutSuccess = nights
    return controller
}

describe('Cloud backup banner', () => {
    it('tells an Owner after 3 nights without a Cloud backup, linking to Backups', async () => {
        renderWithController(<CloudBackupBanner />, home('owner', 3))

        const banner = await screen.findByRole('alert', {
            name: 'Cloud backup',
        })
        expect(banner).toHaveTextContent(/3 nights/)
        expect(
            screen.getByRole('link', { name: 'Open Backups' })
        ).toHaveAttribute('href', '/backups')
    })

    it('stays quiet after fewer nights', async () => {
        const controller = home('owner', 2)
        renderWithController(<CloudBackupBanner />, controller)

        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it('never shows a Member', async () => {
        const controller = home('member', 5)
        renderWithController(<CloudBackupBanner />, controller)

        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(screen.queryByRole('alert')).toBeNull()
    })
})
