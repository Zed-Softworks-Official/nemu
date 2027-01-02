import { failureTitle, healthAlertsCopy } from '@nemu/controller'
import { useEffect, useState } from 'react'
import { AppState, Linking, View } from 'react-native'

import { type HealthAlerts, useHealthAlerts } from '~/components/health-alerts'
import { useHomeSession } from '~/components/home-session'
import { useLastKnownRole } from '~/components/membership-role'
import { NativeToggle } from '~/components/native-toggle'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import {
    askToNotify,
    canNotify,
    notificationsAllowed,
    pushProjectId,
} from '~/lib/phone-notifications'

export function HealthAlertSettings() {
    const alerts = useHealthAlerts()
    const isOwner = useLastKnownRole() === 'owner'
    return canNotify && alerts && isOwner ? (
        <OwnerHealthAlerts alerts={alerts} />
    ) : null
}

function useNotificationsAllowed() {
    const [allowed, setAllowed] = useState<boolean | null>(null)
    useEffect(() => {
        let current = true
        const read = async () => {
            const next = await notificationsAllowed().catch(() => false)
            if (current) setAllowed(next)
        }
        void read()
        const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'active') void read()
        })
        return () => {
            current = false
            subscription.remove()
        }
    }, [])
    return [allowed, setAllowed] as const
}

function OwnerHealthAlerts({ alerts }: { alerts: HealthAlerts }) {
    const controllerId = useHomeSession().activeHome?.controllerId
    const [allowed, setAllowed] = useNotificationsAllowed()
    const [changingTo, setChangingTo] = useState<boolean | null>(null)
    const [refused, setRefused] = useState(false)
    const [failedTo, setFailedTo] = useState<boolean | null>(null)
    if (!controllerId) return null

    const registered = alerts.onThisPhone?.some(
        (row) => row.controllerId === controllerId
    )
    const needsPlan = alerts.covered[controllerId] === false
    const blocked = !needsPlan && allowed === false && (registered || refused)

    async function change(controllerId: string, on: boolean) {
        setChangingTo(on)
        setRefused(false)
        setFailedTo(null)
        try {
            if (!on) {
                await alerts.turnOff(controllerId)
                return
            }
            const granted = await askToNotify()
            setAllowed(granted)
            setRefused(!granted)
            if (granted) await alerts.turnOn(controllerId)
        } catch {
            setFailedTo(on)
        } finally {
            setChangingTo(null)
        }
    }

    return (
        <View className="gap-3">
            <Text
                accessibilityRole="header"
                className="font-medium text-foreground text-lg"
            >
                {healthAlertsCopy.title}
            </Text>
            <Text className="text-muted-foreground text-sm leading-relaxed">
                {healthAlertsCopy.description}
            </Text>
            <View className="min-h-12 flex-row items-center justify-between gap-3">
                <Text className="text-foreground text-sm">
                    {healthAlertsCopy.toggle}
                </Text>
                <NativeToggle
                    disabled={
                        needsPlan ||
                        changingTo !== null ||
                        registered === undefined ||
                        allowed === null
                    }
                    label={healthAlertsCopy.toggle}
                    onValueChange={(on) => void change(controllerId, on)}
                    value={
                        changingTo ??
                        (registered === true && !!allowed && !needsPlan)
                    }
                />
            </View>
            {needsPlan ? (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {healthAlertsCopy.needsPlan}
                </Text>
            ) : registered === undefined ? (
                <Text className="text-muted-foreground text-sm">
                    {healthAlertsCopy.needsInternet}
                </Text>
            ) : null}
            {blocked ? (
                <Notice
                    description={healthAlertsCopy.blocked.description}
                    title={healthAlertsCopy.blocked.title}
                    tone="warning"
                >
                    <Button
                        onPress={() => void Linking.openSettings()}
                        title="Open settings"
                        variant="outline"
                    />
                </Notice>
            ) : null}
            {failedTo !== null ? (
                <Notice
                    description={
                        failedTo && !pushProjectId()
                            ? healthAlertsCopy.missingFromBuild
                            : healthAlertsCopy.checkInternet
                    }
                    title={
                        failedTo
                            ? failureTitle.turnOnHealthAlerts
                            : failureTitle.turnOffHealthAlerts
                    }
                    tone="destructive"
                >
                    <RetryButton
                        onRetry={() => change(controllerId, failedTo)}
                    />
                </Notice>
            ) : null}
        </View>
    )
}
