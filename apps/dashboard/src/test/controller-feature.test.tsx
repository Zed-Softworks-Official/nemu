import { useControllerFeature } from '@nemu/controller'
import { FakeController } from '@nemu/controller/testing'
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from './render-with-controller'

function AutomationsGate() {
    const supported = useControllerFeature('automations')
    if (supported === null) return <p>Checking the Controller</p>
    return <p>{supported ? 'Automations shown' : 'Automations hidden'}</p>
}

function home(options: { lanReachable: boolean; features?: string[] }) {
    return new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        ...options,
    })
}

describe.each([
    ['a Local link', true],
    ['the Relay', false],
])('Controller features over %s (NEM-412)', (_path, lanReachable) => {
    it('shows Automations when the Controller announces them', async () => {
        renderWithController(<AutomationsGate />, home({ lanReachable }))
        expect(await screen.findByText('Automations shown')).toBeTruthy()
    })

    it('hides Automations from a Controller that announces no features', async () => {
        renderWithController(
            <AutomationsGate />,
            home({ lanReachable, features: [] })
        )
        expect(await screen.findByText('Automations hidden')).toBeTruthy()
    })
})

describe('Controller features while unreachable (NEM-412)', () => {
    it('stay unknown, so Automations stay hidden', async () => {
        const controller = home({ lanReachable: false })
        controller.relayReachable = false
        renderWithController(<AutomationsGate />, controller)
        expect(await screen.findByText('Checking the Controller')).toBeTruthy()
        expect(screen.queryByText('Automations shown')).toBeNull()
    })
})
