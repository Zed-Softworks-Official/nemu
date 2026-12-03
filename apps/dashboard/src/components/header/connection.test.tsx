import { FakeController } from '@nemu/controller/testing'
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { ConnectionBadge } from './connection'

function badgeIcon(label: string) {
    return screen.getByText(label).querySelector('svg')
}

describe('Connection badge', () => {
    it('spins its icon while connecting, then holds it still once connected', async () => {
        const controller = new FakeController({
            controllerId: 'lake',
            name: 'Lake House',
            acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        })
        renderWithController(<ConnectionBadge />, controller)

        expect(badgeIcon('Connecting')).toHaveClass('animate-spin')

        await screen.findByText('Home')
        expect(badgeIcon('Home')).not.toHaveClass('animate-spin')
    })
})
