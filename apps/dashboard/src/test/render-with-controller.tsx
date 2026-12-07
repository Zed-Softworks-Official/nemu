import { ControllerProvider } from '@nemu/controller'
import {
    type FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import { render } from '@testing-library/react'
import type { ReactNode } from 'react'

export const DASHBOARD_ACCESS_CLIENT_ID = 'dashboard-access-client'

export function renderWithController(
    ui: ReactNode,
    controller: FakeController
) {
    const accessClientKeyStore = fakeAccessClientKeyStore({
        [controller.controllerId]: DASHBOARD_ACCESS_CLIENT_ID,
    })
    return render(
        <ControllerProvider
            accessClientKeyStore={accessClientKeyStore}
            connectors={fakeControllerConnectors(controller)}
            controllerId={controller.controllerId}
        >
            {ui}
        </ControllerProvider>
    )
}
