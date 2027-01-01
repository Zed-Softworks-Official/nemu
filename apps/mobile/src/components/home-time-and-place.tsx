import {
    CLEAR_LOCATION_CONFIRMATION,
    failureTitle,
    homeTimeAndPlaceCopy,
    STALE_VALUES,
    useController,
} from '@nemu/controller'
import {
    coordinateText,
    effectiveDay,
    formTimezone,
    type HomeTimeAndPlace as HomeTimeAndPlaceValues,
    useHomeTimeAndPlace,
} from '@nemu/controller/home-time-and-place'
import { isListedTimezone, searchTimezones } from '@nemu/controller/timezones'
import {
    type HomeLocation,
    type HomeTimezone,
    roundCoordinate,
} from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import * as Location from 'expo-location'
import { LocateFixed } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, View } from 'react-native'

import { Confirmation } from '~/components/confirmation'
import { Field } from '~/components/field'
import { useLastKnownRole } from '~/components/membership-role'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage, isConnected } from '~/lib/connection'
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
                <OwnerForm
                    current={loaded}
                    onLocation={(location) =>
                        setLoaded((was) => (was ? { ...was, location } : was))
                    }
                    onTimezone={(timezone) =>
                        setLoaded((was) => (was ? { ...was, timezone } : was))
                    }
                />
            ) : (
                <MemberView current={live && !error} loaded={loaded} />
            )}
        </View>
    )
}

function PendingChange({ timezone }: { timezone: HomeTimezone }) {
    if (!timezone.next) return null
    return (
        <Text className="text-muted-foreground text-sm">
            Changes to {timezone.next.timezone} at midnight on{' '}
            {effectiveDay(timezone.next)}.
        </Text>
    )
}

function MemberView({
    loaded,
    current,
}: {
    loaded: HomeTimeAndPlaceValues
    current: boolean
}) {
    const { timezone, location } = loaded
    const valueClass = cn('text-sm', !current && 'text-muted-foreground')
    return (
        <View className="gap-2">
            <Text className="text-muted-foreground text-sm">Home timezone</Text>
            <Text className={valueClass}>
                {timezone.timezone ?? homeTimeAndPlaceCopy.noTimezone}
            </Text>
            <PendingChange timezone={timezone} />
            <Text className="text-muted-foreground text-sm">Home location</Text>
            <Text className={valueClass}>
                {location
                    ? `${location.latitude}, ${location.longitude}`
                    : homeTimeAndPlaceCopy.noLocation}
            </Text>
            <Text className="text-muted-foreground text-sm">
                {homeTimeAndPlaceCopy.ownersOnly}
            </Text>
        </View>
    )
}

type Action = 'timezone' | 'location' | 'clear' | 'phone'

const FAILED: Record<Action, string> = {
    timezone: failureTitle.saveTimezone,
    location: failureTitle.saveLocation,
    clear: failureTitle.clearLocation,
    phone: failureTitle.findThisAccessClient('phone'),
}

function OwnerForm({
    current,
    onTimezone,
    onLocation,
}: {
    current: HomeTimeAndPlaceValues
    onTimezone: (timezone: HomeTimezone) => void
    onLocation: (location: HomeLocation | null) => void
}) {
    const { status, setHomeTimezone, setHomeLocation, clearHomeLocation } =
        useController()
    const live = isConnected(status)
    const saved = current.timezone
    const [timezone, setTimezone] = useState(() => formTimezone(saved))
    const [searching, setSearching] = useState(false)
    const [latitude, setLatitude] = useState('')
    const [longitude, setLongitude] = useState('')
    const [running, setRunning] = useState<Action | null>(null)
    const [error, setError] = useState<{
        action: Action
        message: string
    } | null>(null)
    const [confirmClear, setConfirmClear] = useState(false)
    const busy = running !== null

    const savedTimezone = formTimezone(saved)
    useEffect(() => {
        setTimezone(savedTimezone)
        setSearching(false)
    }, [savedTimezone])
    const matches = searching ? searchTimezones(timezone) : []
    const choosable = isListedTimezone(timezone) || timezone === savedTimezone
    const savedLatitude = coordinateText(current.location?.latitude)
    const savedLongitude = coordinateText(current.location?.longitude)
    useEffect(() => {
        setLatitude(savedLatitude)
        setLongitude(savedLongitude)
    }, [savedLatitude, savedLongitude])

    async function run(action: Action, work: () => Promise<void>) {
        setRunning(action)
        setError(null)
        try {
            await work()
        } catch (cause) {
            setError({ action, message: errorMessage(cause, '') })
        } finally {
            setRunning(null)
        }
    }

    function showLocation(location: HomeLocation | null) {
        setLatitude(coordinateText(location?.latitude))
        setLongitude(coordinateText(location?.longitude))
    }

    const saveTimezone = () =>
        run('timezone', async () => {
            onTimezone(await setHomeTimezone(timezone.trim()))
        })

    const saveLocation = () =>
        run('location', async () => {
            if (latitude.trim() === '' || longitude.trim() === '') {
                throw new Error(homeTimeAndPlaceCopy.bothCoordinates)
            }
            const location = await setHomeLocation({
                latitude: roundCoordinate(Number(latitude)),
                longitude: roundCoordinate(Number(longitude)),
            })
            showLocation(location)
            onLocation(location)
        })

    const clearLocation = () =>
        run('clear', async () => {
            await clearHomeLocation()
            setConfirmClear(false)
            showLocation(null)
            onLocation(null)
        })

    const fillFromPhone = () =>
        run('phone', async () => {
            const permission =
                await Location.requestForegroundPermissionsAsync()
            if (!permission.granted) {
                throw new Error(
                    'Allow location access in Settings, or type the coordinates.'
                )
            }
            const { coords } = await Location.getCurrentPositionAsync({
                accuracy: Location.Accuracy.Low,
            })
            showLocation({
                latitude: roundCoordinate(coords.latitude),
                longitude: roundCoordinate(coords.longitude),
            })
        })

    const disabled = busy || !live

    return (
        <View className="gap-3">
            <Field
                autoCapitalize="none"
                autoCorrect={false}
                editable={!busy}
                label="Home timezone"
                onChangeText={(text) => {
                    setTimezone(text)
                    setSearching(true)
                }}
                placeholder="Search, e.g. London"
                value={timezone}
            />
            {matches.length > 0 ? (
                <View className="rounded-sm border border-border bg-popover">
                    {matches.map((match) => (
                        <Pressable
                            accessibilityLabel={match}
                            accessibilityRole="button"
                            className="min-h-12 justify-center px-3 py-2 active:bg-muted"
                            key={match}
                            onPress={() => {
                                setTimezone(match)
                                setSearching(false)
                            }}
                        >
                            <Text className="text-sm">{match}</Text>
                        </Pressable>
                    ))}
                </View>
            ) : null}
            {choosable ? null : (
                <Text className="text-muted-foreground text-sm">
                    {homeTimeAndPlaceCopy.pickTimezone}
                </Text>
            )}
            {saved.timezone === null ? (
                <Text className="text-muted-foreground text-sm">
                    {homeTimeAndPlaceCopy.firstTimezone}
                </Text>
            ) : (
                <PendingChange timezone={saved} />
            )}
            <View className="flex-row">
                <Button
                    busy={running === 'timezone'}
                    disabled={disabled || !choosable}
                    onPress={() => void saveTimezone()}
                    title={running === 'timezone' ? 'Saving…' : 'Save timezone'}
                    variant="outline"
                />
            </View>
            <View className="flex-row gap-3">
                <Field
                    className="flex-1"
                    editable={!busy}
                    keyboardType="numbers-and-punctuation"
                    label="Latitude"
                    onChangeText={setLatitude}
                    placeholder="51.51"
                    value={latitude}
                />
                <Field
                    className="flex-1"
                    editable={!busy}
                    keyboardType="numbers-and-punctuation"
                    label="Longitude"
                    onChangeText={setLongitude}
                    placeholder="-0.13"
                    value={longitude}
                />
            </View>
            <View className="flex-row flex-wrap gap-2">
                <Button
                    busy={running === 'phone'}
                    disabled={busy}
                    icon={LocateFixed}
                    onPress={() => void fillFromPhone()}
                    title={
                        running === 'phone'
                            ? 'Finding this phone…'
                            : 'Use this phone’s location'
                    }
                    variant="outline"
                />
                <Button
                    busy={running === 'location'}
                    disabled={disabled}
                    onPress={() => void saveLocation()}
                    title={running === 'location' ? 'Saving…' : 'Save location'}
                    variant="outline"
                />
                {confirmClear ? null : (
                    <Button
                        disabled={disabled || current.location === null}
                        onPress={() => setConfirmClear(true)}
                        title="Clear location"
                        variant="ghost"
                    />
                )}
            </View>
            {confirmClear ? (
                <Confirmation
                    busy={running === 'clear'}
                    copy={CLEAR_LOCATION_CONFIRMATION}
                    disabled={disabled}
                    onCancel={() => setConfirmClear(false)}
                    onConfirm={() => void clearLocation()}
                />
            ) : null}
            {error ? (
                <Notice
                    description={error.message}
                    title={FAILED[error.action]}
                    tone="destructive"
                />
            ) : null}
        </View>
    )
}
