import { useStateFields } from '@nemu/controller/automation-hooks'
import { useHomeTimeAndPlace } from '@nemu/controller/home-time-and-place'
import { FakeController } from '@nemu/controller/testing'
import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from './render-with-controller'

function home() {
    return new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        lanReachable: true,
    })
}

const refuse = () => {
    throw new Error('no')
}

function TimeAndPlace() {
    const { loaded, error, reload } = useHomeTimeAndPlace()
    return (
        <>
            <p>{error ? 'failed' : loaded ? 'loaded' : 'loading'}</p>
            <button onClick={reload} type="button">
                Try again
            </button>
        </>
    )
}

function Fields() {
    const { state, reload } = useStateFields()
    return (
        <>
            <p>{state}</p>
            <button onClick={reload} type="button">
                Try again
            </button>
        </>
    )
}

describe('Reading again without a remount', () => {
    it('recovers the Home time and place', async () => {
        const controller = home()
        controller.automations.homeTimezone = refuse
        renderWithController(<TimeAndPlace />, controller)
        expect(await screen.findByText('failed')).toBeInTheDocument()

        Reflect.deleteProperty(controller.automations, 'homeTimezone')
        fireEvent.click(screen.getByText('Try again'))

        expect(screen.getByText('loading')).toBeInTheDocument()
        expect(await screen.findByText('loaded')).toBeInTheDocument()
    })

    it('recovers what the Devices can do', async () => {
        const controller = home()
        controller.automations.deviceStateFields = refuse
        renderWithController(<Fields />, controller)
        expect(await screen.findByText('failed')).toBeInTheDocument()

        Reflect.deleteProperty(controller.automations, 'deviceStateFields')
        fireEvent.click(screen.getByText('Try again'))

        expect(screen.getByText('loading')).toBeInTheDocument()
        expect(await screen.findByText('loaded')).toBeInTheDocument()
    })
})
