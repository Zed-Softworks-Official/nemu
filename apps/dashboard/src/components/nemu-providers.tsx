'use client'

import { useAuth } from '@clerk/nextjs'
import {
    api,
    ConvexProviderWithClerk,
    ConvexReactClient,
    useConvexAuth,
} from '@nemu/cloud'
import { ControllerProvider, type RelayApi } from '@nemu/controller'

import { env } from '~/env'
import {
    dashboardBackupKeyStore,
    dashboardKeyStore,
} from '~/lib/access-client-keys'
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
            backupKeyStore={dashboardBackupKeyStore}
            convex={convex}
            localLinkSetupApi={localLinkSetupApi}
            relayAllowed={isAuthenticated}
            relayApi={relayApi}
        >
            {props.children}
        </ControllerProvider>
    )
}
