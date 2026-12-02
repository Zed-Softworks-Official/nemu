'use client'

import { useAuth } from '@clerk/nextjs'
import {
    api,
    ConvexProviderWithClerk,
    ConvexReactClient,
    useConvexAuth,
} from '@nemu/cloud'
import {
    type ControllerConnectors,
    ControllerProvider,
    type RelayApi,
} from '@nemu/controller'

import { env } from '~/env'
import { dashboardKeyStore } from '~/lib/access-client-keys'
import { localLinkSetupApi } from '~/lib/local-link'

const convex = new ConvexReactClient(
    env.NEXT_PUBLIC_CONVEX_URL.replace(/\/$/, '')
)

// Sealed envelopes only (ADR-0001): RelayTransport seals every request with
// this browser's Access Client keys.
const relayApi: RelayApi = {
    send: api.relay.send,
    responses: api.relay.responses,
    acknowledge: api.relay.acknowledge,
    membership: api.relay.membership,
}

// The dashboard reaches the Controller over a WebRTC Local link or the Relay
// (ADR-0044), never by probing LAN addresses over HTTP.
const connectors: Partial<ControllerConnectors> = {
    discover: async () => null,
}

export function NemuProvider(props: { children: React.ReactNode }) {
    return (
        <ConvexProviderWithClerk client={convex} useAuth={useAuth}>
            <PairedControllerProvider>
                {props.children}
            </PairedControllerProvider>
        </ConvexProviderWithClerk>
    )
}

function PairedControllerProvider(props: { children: React.ReactNode }) {
    const { isAuthenticated } = useConvexAuth()

    return (
        <ControllerProvider
            accessClientKeyStore={dashboardKeyStore}
            connectors={connectors}
            convex={convex}
            localLinkSetupApi={localLinkSetupApi}
            relayAllowed={isAuthenticated}
            relayApi={relayApi}
        >
            {props.children}
        </ControllerProvider>
    )
}
