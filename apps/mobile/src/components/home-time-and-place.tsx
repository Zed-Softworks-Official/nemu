import {
    CLEAR_LOCATION_CONFIRMATION,
    failureTitle,
    homeTimeAndPlaceCopy,
    STALE_VALUES,
    useController,
} from '@nemu/controller'
import {
    effectiveDay,
    type HomeTimeAndPlace as HomeTimeAndPlaceValues,
    useHomeTimeAndPlace,
} from '@nemu/controller/home-time-and-place'
import type { HomeTimezone } from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { useRouter, useSegments } from 'expo-router'
import { useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import { Confirmation } from '~/components/confirmation'
import { useLastKnownRole } from '~/components/membership-role'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage, isConnected } from '~/lib/connection'
import { homeLocationHref, homeTimezoneHref } from '~/lib/tab-routes'
import { useAutomationsSupported } from '~/lib/use-automations-supported'
import { useOnReconnect } from '~/lib/use-on-reconnect'

export function HomeTimeAndPlace() {
    const supported = useAutomationsSupported()
    const role = useLastKnownRole()
    if (supported !== true || role === null) return null
    return <HomeTimeAndPlaceSection owner={role === 'owner'} />
}

function HomeTimeAndPlaceSection({ owner }: { owner: boolean }) {
    const { status } = useController()
    const live = isConnected(status)
    const { loaded, error, reload, setLoaded } = useHomeTimeAndPlace()
    useOnReconnect(reload)
    if (loaded === null && !live) return null

    return (
        <View className="gap-3">
            <Text
                accessibilityRole="header"
                className="font-medium text-foreground text-lg"
            >
                {homeTimeAndPlaceCopy.title}
            </Text>
            <Text className="text-muted-foreground text-sm leading-relaxed">
                {homeTimeAndPlaceCopy.description}
            </Text>
            {loaded !== null && error && live ? (
                <Notice
                    description={`${STALE_VALUES} ${errorMessage(error, '')}`.trim()}
                    title={failureTitle.refreshHomeTimeAndPlace}
                    tone="destructive"
                >
                    <RetryButton onRetry={reload} />
                </Notice>
            ) : null}
            {loaded === null ? (
                error ? (
                    <Empty
                        description={errorMessage(error, '')}
                        failed
                        title={failureTitle.loadHomeTimeAndPlace}
                    >
                        <RetryButton onRetry={reload} />
                    </Empty>
                ) : (
                    <ActivityIndicator
                        accessibilityLabel="Reading the Home settings…"
                        color={colors.primary}
                    />
                )
            ) : owner ? (
                <OwnerView
                    current={live && !error}
                    loaded={loaded}
                    onCleared={() =>
                        setLoaded((was) =>
                            was ? { ...was, location: null } : was
                        )
                    }
                />
            ) : (
                <MemberView current={live && !error} loaded={loaded} />
            )}
        </View>
    )
}

export function PendingChange({ timezone }: { timezone: HomeTimezone }) {
    if (!timezone.next) return null
    return (
        <Text className="text-muted-foreground text-sm">
            Changes to {timezone.next.timezone} at midnight on{' '}
            {effectiveDay(timezone.next)}.
        </Text>
    )
}

function SavedTimezone({
    loaded: { timezone },
    current,
}: {
    loaded: HomeTimeAndPlaceValues
    current: boolean
}) {
    return (
        <View className="gap-1">
            <Text className="text-muted-foreground text-sm">Home timezone</Text>
            <Text
                className={cn('text-sm', !current && 'text-muted-foreground')}
            >
                {timezone.timezone ?? homeTimeAndPlaceCopy.noTimezone}
            </Text>
            <PendingChange timezone={timezone} />
        </View>
    )
}

function SavedLocation({
    loaded: { location },
    current,
}: {
    loaded: HomeTimeAndPlaceValues
    current: boolean
}) {
    return (
        <View className="gap-1">
            <Text className="text-muted-foreground text-sm">Home location</Text>
            <Text
                className={cn('text-sm', !current && 'text-muted-foreground')}
            >
                {location
                    ? `${location.latitude}, ${location.longitude}`
                    : homeTimeAndPlaceCopy.noLocation}
            </Text>
        </View>
    )
}

function MemberView(props: {
    loaded: HomeTimeAndPlaceValues
    current: boolean
}) {
    return (
        <View className="gap-3">
            <SavedTimezone {...props} />
            <SavedLocation {...props} />
            <Text className="text-muted-foreground text-sm">
                {homeTimeAndPlaceCopy.ownersOnly}
            </Text>
        </View>
    )
}

function OwnerView({
    loaded,
    current,
    onCleared,
}: {
    loaded: HomeTimeAndPlaceValues
    current: boolean
    onCleared: () => void
}) {
    const router = useRouter()
    const segments = useSegments()
    const { status, clearHomeLocation } = useController()
    const [confirming, setConfirming] = useState(false)
    const [clearing, setClearing] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const disabled = clearing || !isConnected(status)

    async function clear() {
        setClearing(true)
        setError(null)
        try {
            await clearHomeLocation()
            setConfirming(false)
            onCleared()
        } catch (cause) {
            setError(errorMessage(cause, ''))
        } finally {
            setClearing(false)
        }
    }

    return (
        <View className="gap-4">
            <View className="gap-3">
                <SavedTimezone current={current} loaded={loaded} />
                <View className="flex-row">
                    <Button
                        disabled={disabled}
                        onPress={() => router.push(homeTimezoneHref(segments))}
                        title={homeTimeAndPlaceCopy.changeTimezone}
                        variant="outline"
                    />
                </View>
            </View>
            <View className="gap-3">
                <SavedLocation current={current} loaded={loaded} />
                <View className="flex-row flex-wrap gap-2">
                    <Button
                        disabled={disabled}
                        onPress={() => router.push(homeLocationHref(segments))}
                        title={homeTimeAndPlaceCopy.changeLocation}
                        variant="outline"
                    />
                    {confirming || loaded.location === null ? null : (
                        <Button
                            disabled={disabled}
                            onPress={() => setConfirming(true)}
                            title="Clear location"
                            variant="ghost"
                        />
                    )}
                </View>
                {confirming ? (
                    <Confirmation
                        busy={clearing}
                        copy={CLEAR_LOCATION_CONFIRMATION}
                        disabled={disabled}
                        onCancel={() => setConfirming(false)}
                        onConfirm={() => void clear()}
                    />
                ) : null}
                {error !== null ? (
                    <Notice
                        description={error}
                        title={failureTitle.clearLocation}
                        tone="destructive"
                    />
                ) : null}
            </View>
        </View>
    )
}
