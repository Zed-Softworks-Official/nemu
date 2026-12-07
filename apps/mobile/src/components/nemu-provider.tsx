import { useAuth } from '@clerk/expo'
import {
    api,
    ConvexProviderWithClerk,
    ConvexReactClient,
    useConvexAuth,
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
    HomeSessionProvider,
    type HomeSessionServices,
    type MobileHome,
} from '~/components/home-session'
import { env } from '~/env'
import { clientLabel } from '~/lib/client-label'
import { browseMdns } from '~/lib/mdns-browser'
import {
    createSecureAccessClientKeyStore,
    createSecureActiveHomeStore,
    createSecureAttentionDismissalStore,
    createSecureBackupKeyStore,
    createSecureHomeListStore,
    createSecureHomeSubnetStore,
    createSecureLastHostStore,
    createSecureTypedAddressStore,
    createSecureUpdateMemoryStore,
    forgetOldControllerIds,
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

export function NemuProvider(props: { children: React.ReactNode }) {
    return (
        <ConvexProviderWithClerk client={convex} useAuth={useAuth}>
            <AccountHomeSession>{props.children}</AccountHomeSession>
        </ConvexProviderWithClerk>
    )
}

function AccountHomeSession(props: { children: React.ReactNode }) {
    const { userId } = useAuth()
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

    const homeListStore = useMemo(() => {
        void forgetOldControllerIds(accountId).catch(() => {})
        return createSecureHomeListStore(accountId)
    }, [accountId])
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
    const dismissals = useMemo(
        () => createSecureAttentionDismissalStore(accountId),
        [accountId]
    )

    return (
        <AttentionDismissalsContext.Provider value={dismissals}>
            <HomeSessionProvider
                convex={convex}
                homes={homes}
                relayAllowed={isAuthenticated}
                relayApi={relayApi}
                services={services}
            >
                {props.children}
            </HomeSessionProvider>
        </AttentionDismissalsContext.Provider>
    )
}
