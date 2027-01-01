import { FakeController } from '@nemu/controller/testing'
import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { EnergyDashboard } from './energy-dashboard'

const user = { id: 'user-1', primaryEmailAddress: null }

vi.mock('@clerk/nextjs', () => ({
    useUser: () => ({ user, isLoaded: true }),
}))

function home(
    options: Partial<ConstructorParameters<typeof FakeController>[0]> = {}
) {
    return new FakeController({
        controllerId: 'lake',
        name: 'Lake House',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        ...options,
    })
}

describe('Energy page', () => {
    it('keeps the page title while it loads', async () => {
        const { container } = renderWithController(<EnergyDashboard />, home())

        expect(
            screen.getByRole('heading', { name: 'Energy' })
        ).toBeInTheDocument()
        expect(
            container.querySelector('[data-slot="skeleton"]')
        ).toBeInTheDocument()
        expect(
            await screen.findByText('No Home meter is set')
        ).toBeInTheDocument()
    })

    it('warns when the Controller can’t be reached', async () => {
        renderWithController(
            <EnergyDashboard />,
            home({ lanReachable: false, relayReachable: false })
        )

        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeInTheDocument()
        expect(
            screen.getByRole('button', { name: 'Try again' })
        ).toBeInTheDocument()
    })

    it('stops showing a loading chart once History fails', async () => {
        const controller = home({
            homeMeter: {
                id: 'meter-1',
                effectiveFrom: '2026-10-19T01:00:00.000Z',
                effectiveUntil: null,
                powerCapabilityId: 'power-1',
                importedEnergyCapabilityId: null,
                exportedEnergyCapabilityId: null,
                protocol: 'matter',
                deviceExternalId: 'meter-a',
                componentPath: [],
                physicalScopeKind: 'device',
                physicalScopeComponentId: '',
            },
        })
        const { container } = renderWithController(
            <EnergyDashboard />,
            controller
        )

        expect(
            await screen.findByText('Couldn’t load History')
        ).toBeInTheDocument()
        expect(screen.getByText('No History to show')).toBeInTheDocument()
        expect(container.querySelector('[data-slot="skeleton"]')).toBeNull()
    })

    it('still says so when only today’s energy fails to load', async () => {
        const controller = home({
            homeMeter: {
                id: 'meter-1',
                effectiveFrom: '2026-10-19T01:00:00.000Z',
                effectiveUntil: null,
                powerCapabilityId: 'power-1',
                importedEnergyCapabilityId: 'energy-1',
                exportedEnergyCapabilityId: null,
                protocol: 'matter',
                deviceExternalId: 'meter-a',
                componentPath: [],
                physicalScopeKind: 'device',
                physicalScopeComponentId: '',
            },
        })
        controller.history = (query) => {
            if (query.metric !== 'power') throw new Error('No History today.')
            return {
                type: 'historyQueryResult',
                requestId: 'history-1',
                asOf: query.end,
                incomplete: false,
                series: [],
                reasons: [],
            }
        }
        renderWithController(<EnergyDashboard />, controller)

        expect(
            await screen.findByText('No History in this range')
        ).toBeInTheDocument()
        expect(screen.getByText('Couldn’t load History')).toBeInTheDocument()
    })
})
