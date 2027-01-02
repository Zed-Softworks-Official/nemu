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

        expect(badgeIcon('Connecting…')).toHaveClass('animate-spin')

        await screen.findByText('Home network')
        expect(badgeIcon('Home network')).not.toHaveClass('animate-spin')
    })

    for (const { name, label, lanReachable, relayReachable, variant } of [
        {
            name: 'shows Relay as an ordinary path',
            label: 'Relay',
            lanReachable: false,
            relayReachable: true,
            variant: 'outline',
        },
        {
            name: 'warns when the Controller can’t be reached',
            label: 'Offline',
            lanReachable: false,
            relayReachable: false,
            variant: 'warning-soft',
        },
    ]) {
        it(name, async () => {
            renderWithController(
                <ConnectionBadge />,
                new FakeController({
                    controllerId: 'lake',
                    name: 'Lake House',
                    acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
                    lanReachable,
                    relayReachable,
                })
            )
            expect(await screen.findByText(label)).toHaveAttribute(
                'data-variant',
                variant
            )
        })
    }

    it('says remote access needs a Plan, and links to the Plans', async () => {
        renderWithController(
            <ConnectionBadge />,
            new FakeController({
                controllerId: 'lake',
                name: 'Lake House',
                acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
                lanReachable: false,
                relayCovered: false,
            })
        )
        const badge = await screen.findByRole('link', {
            name: 'Remote access needs a Cloud Plan',
        })
        expect(badge).toHaveAttribute('href', '/plan')
        expect(badge).toHaveAttribute('data-variant', 'warning-soft')
    })
})
