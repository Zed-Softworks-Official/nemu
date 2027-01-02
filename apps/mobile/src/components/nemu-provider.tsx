import { useAuth } from '@clerk/expo'
import {
    api,
    ConvexProviderWithClerk,
    ConvexReactClient,
    useConvexAuth,
    useQueries,
    useQuery,
} from '@nemu/cloud'
import {
    type CloudBackupApi,
    pairOverLocalLink,
    type RelayApi,
} from '@nemu/controller'
import { useEffect, useMemo, useRef } from 'react'
import { AttentionDismissalsContext } from '~/components/automation-banners'
import {
    type HealthAlertsCloud,
    HealthAlertsProvider,
    StopAlertsOnceUnpaired,
} from '~/components/health-alerts'
import {
    HomeSessionProvider,
    type HomeSessionServices,
    type MobileHome,
} from '~/components/home-session'
import { FallbackDismissalsContext } from '~/components/updating-page'
import { env } from '~/env'
import { clientLabel } from '~/lib/client-label'
import { browseMdns } from '~/lib/mdns-browser'
import { stopPhoneNotifications } from '~/lib/phone-notifications'
import {
    createSecureAccessClientKeyStore,
    createSecureActiveHomeStore,
    createSecureAttentionDismissalStore,
    createSecureBackupKeyStore,
    createSecureFallbackDismissalStore,
    createSecureHomeListStore,
    createSecureHomeSubnetStore,
    createSecureLastHostStore,
    createSecureTypedAddressStore,
    createSecureUpdateMemoryStore,
} from '~/lib/secure-credential-store'

const convex = new ConvexReactClient(
    env.EXPO_PUBLIC_CONVEX_URL.replace(/\/$/, '')
)

const relayApi: RelayApi = {
    send: api.relay.send,
    responses: api.relay.responses,
    acknowledge: api.relay.acknowledge,
    membership: api.relay.membership,
}

const cloudBackupApi: CloudBackupApi = {
    listForHome: api.cloudBackups.listForHome,
    listMine: api.cloudBackups.listMine,
    downloadGrant: api.cloudBackups.downloadGrant,
    remove: api.cloudBackups.remove,
}

const registerHealthPush: HealthAlertsCloud['register'] = (phone) =>
    convex.mutation(api.healthPush.register, phone)

const unregisterHealthPush: HealthAlertsCloud['unregister'] = (phone) =>
    convex.mutation(api.healthPush.unregister, phone)

function useCoveredHomes(homes: MobileHome[] | undefined) {
    const answers = useQueries(
        useMemo(
            () =>
                Object.fromEntries(
                    (homes ?? []).map(({ controllerId }) => [
                        controllerId,
                        { query: api.plans.home, args: { controllerId } },
                    ])
                ),
            [homes]
        )
    )
    return useMemo(
        () =>
            Object.fromEntries(
                Object.entries(answers).flatMap(([controllerId, home]) =>
                    home && !(home instanceof Error)
                        ? [[controllerId, home.source !== null]]
                        : []
                )
            ),
        [answers]
    )
}

export function NemuProvider(props: { children: React.ReactNode }) {
    return (
        <ConvexProviderWithClerk client={convex} useAuth={useAuth}>
            <AccountHomeSession>{props.children}</AccountHomeSession>
        </ConvexProviderWithClerk>
    )
}

function AccountHomeSession(props: { children: React.ReactNode }) {
    const { userId } = useAuth()
    const signedOut = userId === null
    useEffect(() => {
        if (signedOut) stopPhoneNotifications().catch(() => {})
    }, [signedOut])
    const accountId = userId ?? 'signed-out'
    return (
        <AccountHomes accountId={accountId} key={accountId}>
            {props.children}
        </AccountHomes>
    )
}

function AccountHomes(props: { accountId: string; children: React.ReactNode }) {
    const { accountId } = props
    const { isAuthenticated } = useConvexAuth()
    const { getToken } = useAuth()
    const getTokenRef = useRef(getToken)
    getTokenRef.current = getToken

    const homeListStore = useMemo(
        () => createSecureHomeListStore(accountId),
        [accountId]
    )
    const mine = useQuery(
        api.controllers.listMine,
        isAuthenticated ? {} : 'skip'
    )
    const liveHomes = useMemo<MobileHome[] | undefined>(
        () =>
            mine?.map((row) => ({
                controllerId: row.controllerId,
                name: row.name,
            })),
        [mine]
    )
    useEffect(() => {
        if (liveHomes) homeListStore.set(liveHomes)
    }, [homeListStore, liveHomes])
    const homes = useMemo(
        () => liveHomes ?? homeListStore.get() ?? undefined,
        [homeListStore, liveHomes]
    )

    const services = useMemo<HomeSessionServices>(
        () => ({
            accessClientKeyStore: createSecureAccessClientKeyStore(accountId),
            backupKeyStore: createSecureBackupKeyStore(accountId),
            cloudBackups: { convex, api: cloudBackupApi },
            activeHomeStore: createSecureActiveHomeStore(accountId),
            homeSubnetStore: createSecureHomeSubnetStore(accountId),
            typedAddressStore: createSecureTypedAddressStore(accountId),
            lastHostStore: createSecureLastHostStore(accountId),
            updateMemoryStore: createSecureUpdateMemoryStore(accountId),
            browseLan: browseMdns,
            pairOnLink: async (home, link, staging, progress) => {
                await pairOverLocalLink(link, {
                    ...progress,
                    controllerId: home.controllerId,
                    clientLabel: clientLabel(),
                    getToken: (options) => getTokenRef.current(options),
                    keyStore: staging,
                })
            },
        }),
        [accountId]
    )
    const registrations = useQuery(
        api.healthPush.mine,
        isAuthenticated ? {} : 'skip'
    )
    const covered = useCoveredHomes(liveHomes)
    const healthAlerts = useMemo(
        () => ({
            registrations,
            covered,
            register: registerHealthPush,
            unregister: unregisterHealthPush,
        }),
        [registrations, covered]
    )
    const dismissals = useMemo(
        () => createSecureAttentionDismissalStore(accountId),
        [accountId]
    )
    const fallbackDismissals = useMemo(
        () => createSecureFallbackDismissalStore(accountId),
        [accountId]
    )

    return (
        <AttentionDismissalsContext.Provider value={dismissals}>
            <FallbackDismissalsContext.Provider value={fallbackDismissals}>
                <HealthAlertsProvider
                    accessClientKeyStore={services.accessClientKeyStore}
                    cloud={healthAlerts}
                >
                    <HomeSessionProvider
                        convex={convex}
                        homes={homes}
                        relayAllowed={isAuthenticated}
                        relayApi={relayApi}
                        services={services}
                    >
                        <StopAlertsOnceUnpaired />
                        {props.children}
                    </HomeSessionProvider>
                </HealthAlertsProvider>
            </FallbackDismissalsContext.Provider>
        </AttentionDismissalsContext.Provider>
    )
}
