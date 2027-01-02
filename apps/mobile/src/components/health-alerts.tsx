import type { AccessClientKeyStore } from '@nemu/controller'
import {
    clearLastNotificationResponse,
    useLastNotificationResponse,
} from 'expo-notifications'
import { useRouter, useSegments } from 'expo-router'
import {
    createContext,
    type ReactNode,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
} from 'react'
import { AppState } from 'react-native'

import { useHomeSession } from '~/components/home-session'
import {
    canNotify,
    notificationsAllowed,
    phonePushToken,
} from '~/lib/phone-notifications'
import { systemHref } from '~/lib/tab-routes'

type Phone = { controllerId: string; accessClientId: string }

export type HealthAlertRegistration = Phone & { registrationId: string }

export type HealthAlertsCloud = {
    registrations: HealthAlertRegistration[] | undefined
    covered: Record<string, boolean>
    register: (phone: Phone & { expoPushToken: string }) => Promise<unknown>
    unregister: (phone: Phone) => Promise<unknown>
}

export type HealthAlerts = {
    onThisPhone: HealthAlertRegistration[] | undefined
    covered: Record<string, boolean>
    turnOn: (controllerId: string) => Promise<void>
    turnOff: (controllerId: string) => Promise<void>
}

const HealthAlertsContext = createContext<HealthAlerts | null>(null)

export function useHealthAlerts(): HealthAlerts | null {
    return useContext(HealthAlertsContext)
}

export function HealthAlertsProvider({
    cloud,
    accessClientKeyStore,
    children,
}: {
    cloud: HealthAlertsCloud
    accessClientKeyStore: AccessClientKeyStore
    children: ReactNode
}) {
    const { registrations, covered, register, unregister } = cloud
    const [accessClientIds, setAccessClientIds] = useState<
        Record<string, string | null>
    >({})

    const readAccessClientId = useCallback(
        async (controllerId: string) => {
            const record = await accessClientKeyStore
                .load(controllerId)
                .catch(() => null)
            const id = record?.enrollment.accessClientId ?? null
            setAccessClientIds((known) => ({ ...known, [controllerId]: id }))
            return id
        },
        [accessClientKeyStore]
    )

    useEffect(() => {
        for (const { controllerId } of registrations ?? []) {
            if (!(controllerId in accessClientIds)) {
                void readAccessClientId(controllerId)
            }
        }
    }, [accessClientIds, readAccessClientId, registrations])

    const onThisPhone = useMemo(
        () =>
            registrations?.every((row) => row.controllerId in accessClientIds)
                ? registrations.filter(
                      (row) =>
                          accessClientIds[row.controllerId] ===
                          row.accessClientId
                  )
                : undefined,
        [accessClientIds, registrations]
    )

    const [opened, setOpened] = useState(0)
    useEffect(() => {
        const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'active') setOpened((count) => count + 1)
        })
        return () => subscription.remove()
    }, [])

    const tokenIsFresh = useRef(false)
    useEffect(() => {
        if (tokenIsFresh.current || !canNotify || !onThisPhone?.length) return
        tokenIsFresh.current = true
        const refresh = async () => {
            if (!(await notificationsAllowed())) return false
            const expoPushToken = await phonePushToken()
            await Promise.all(
                onThisPhone.map(({ controllerId, accessClientId }) =>
                    register({ controllerId, accessClientId, expoPushToken })
                )
            )
            return true
        }
        refresh()
            .catch(() => false)
            .then((refreshed) => {
                tokenIsFresh.current = refreshed
            })
    }, [onThisPhone, opened, register])

    const turnOn = useCallback(
        async (controllerId: string) => {
            const accessClientId = await readAccessClientId(controllerId)
            if (!accessClientId) throw new Error('This phone is not paired')
            const expoPushToken = await phonePushToken()
            tokenIsFresh.current = true
            await register({ controllerId, accessClientId, expoPushToken })
        },
        [readAccessClientId, register]
    )

    const turnOff = useCallback(
        async (controllerId: string) => {
            const row = onThisPhone?.find(
                (row) => row.controllerId === controllerId
            )
            if (!row) return
            await unregister({
                controllerId,
                accessClientId: row.accessClientId,
            })
        },
        [onThisPhone, unregister]
    )

    const value = useMemo(
        () => ({ onThisPhone, covered, turnOn, turnOff }),
        [onThisPhone, covered, turnOn, turnOff]
    )

    return (
        <HealthAlertsContext.Provider value={value}>
            {children}
        </HealthAlertsContext.Provider>
    )
}

export function StopAlertsOnceUnpaired() {
    const alerts = useHealthAlerts()
    const { activeHome, route } = useHomeSession()
    const turnOff = alerts?.turnOff
    const unpaired = route === 'pair' ? activeHome?.controllerId : undefined
    useEffect(() => {
        if (unpaired) turnOff?.(unpaired).catch(() => {})
    }, [turnOff, unpaired])
    return null
}

export function HealthAlertTaps() {
    const alerts = useHealthAlerts()
    return canNotify && alerts ? (
        <OpenTappedAlert onThisPhone={alerts.onThisPhone} />
    ) : null
}

function OpenTappedAlert({ onThisPhone }: Pick<HealthAlerts, 'onThisPhone'>) {
    const response = useLastNotificationResponse()
    const { activeHome, homes, selectHome } = useHomeSession()
    const router = useRouter()
    const segments = useSegments()
    const registrationId =
        response?.notification.request.content.data?.registrationId
    const activeId = activeHome?.controllerId

    useEffect(() => {
        if (typeof registrationId !== 'string') return
        const mayBeAnotherHome = homes?.length !== 1
        if (mayBeAnotherHome && !onThisPhone) return
        const alerting = onThisPhone?.find(
            (row) => row.registrationId === registrationId
        )?.controllerId
        const isListed = homes?.some((home) => home.controllerId === alerting)
        if (alerting && isListed && alerting !== activeId) {
            selectHome(alerting)
            return
        }
        clearLastNotificationResponse()
        router.navigate(systemHref(segments))
    }, [
        activeId,
        homes,
        onThisPhone,
        registrationId,
        router,
        segments,
        selectHome,
    ])
    return null
}
