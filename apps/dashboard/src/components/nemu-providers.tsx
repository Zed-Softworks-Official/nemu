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
import { CloudBackupConvexProvider } from '~/lib/cloud-backup-convex'
import { cloudBackupConvexUrl } from '~/lib/cloud-backup-convex-url'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'
import { localLinkSetupApi } from '~/lib/local-link'

const convexUrl = env.NEXT_PUBLIC_CONVEX_URL.replace(/\/$/, '')
const convex = new ConvexReactClient(convexUrl)

// A Canary Home's Cloud backups are in production Convex (ADR-0045).
const backupConvexUrl = cloudBackupConvexUrl({
    channel: DASHBOARD_CHANNEL,
    convexUrl,
    override: env.NEXT_PUBLIC_CLOUD_BACKUP_CONVEX_URL,
})
const cloudBackupConvex =
    backupConvexUrl === convexUrl
        ? convex
        : new ConvexReactClient(backupConvexUrl)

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
        <CloudBackupConvexProvider client={cloudBackupConvex} main={convex}>
            <ConvexProviderWithClerk client={convex} useAuth={useAuth}>
                <PairedControllerProvider>
                    {props.children}
                </PairedControllerProvider>
            </ConvexProviderWithClerk>
        </CloudBackupConvexProvider>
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
