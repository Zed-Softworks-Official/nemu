import { useController, useControllerFeature } from '@nemu/controller'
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
import * as Location from 'expo-location'
import { TriangleAlert } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, View } from 'react-native'

import { useMembershipRole } from '~/components/membership-role'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Empty } from '~/components/ui/empty'
import { Input } from '~/components/ui/input'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage, isConnected } from '~/lib/connection'

export const HOME_READ_FAILED = 'Couldn’t load the Home time and place'

export function HomeTimeAndPlace() {
    const supported = useControllerFeature('automations')
    const role = useMembershipRole()
    const [attempt, setAttempt] = useState(0)
    if (supported !== true || role === null) return null
    return (
        <HomeTimeAndPlaceSection
            key={attempt}
            onRetry={() => setAttempt((was) => was + 1)}
            owner={role === 'owner'}
        />
    )
}

function HomeTimeAndPlaceSection({
    owner,
    onRetry,
}: {
    owner: boolean
    onRetry: () => void
}) {
    const { loaded, error, setLoaded } = useHomeTimeAndPlace()

    return (
        <View className="gap-3">
            <Text
                accessibilityRole="header"
                className="font-medium text-foreground text-lg"
            >
                Home time and place
            </Text>
            <Text className="text-muted-foreground text-sm leading-relaxed">
                Schedules run in the Home timezone. Sunrise and sunset use the
                Home location, rounded to about 1 km. Both stay on the
                Controller.
            </Text>
            {loaded === null ? (
                error ? (
                    <View accessibilityRole="alert">
                        <Empty
                            description={errorMessage(error, '')}
                            icon={TriangleAlert}
                            title={HOME_READ_FAILED}
                        >
                            <Button
                                onPress={onRetry}
                                title="Try again"
                                variant="outline"
                            />
                        </Empty>
                    </View>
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
                <MemberView loaded={loaded} />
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

function MemberView({ loaded }: { loaded: HomeTimeAndPlaceValues }) {
    const { timezone, location } = loaded
    return (
        <View className="gap-2">
            <Text className="text-muted-foreground text-sm">Home timezone</Text>
            <Text className="text-sm">
                {timezone.timezone ?? 'Timezone not set'}
            </Text>
            <PendingChange timezone={timezone} />
            <Text className="text-muted-foreground text-sm">Home location</Text>
            <Text className="text-sm">
                {location
                    ? `${location.latitude}, ${location.longitude}`
                    : 'Location not set'}
            </Text>
            <Text className="text-muted-foreground text-sm">
                Only Owners can change these.
            </Text>
        </View>
    )
}

function Field({
    label,
    value,
    onChangeText,
    editable,
    placeholder,
    numeric,
}: {
    label: string
    value: string
    onChangeText: (value: string) => void
    editable: boolean
    placeholder: string
    numeric?: boolean
}) {
    return (
        <View className="flex-1 gap-1">
            <Text className="text-muted-foreground text-sm">{label}</Text>
            <Input
                accessibilityLabel={label}
                autoCapitalize="none"
                autoCorrect={false}
                editable={editable}
                keyboardType={numeric ? 'numbers-and-punctuation' : 'default'}
                onChangeText={onChangeText}
                placeholder={placeholder}
                value={value}
            />
        </View>
    )
}

type Action = 'timezone' | 'location' | 'clear' | 'phone'

const FAILED: Record<Action, string> = {
    timezone: 'Couldn’t save the timezone',
    location: 'Couldn’t save the location',
    clear: 'Couldn’t clear the location',
    phone: 'Couldn’t use this phone’s location',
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
    const [latitude, setLatitude] = useState(
        coordinateText(current.location?.latitude)
    )
    const [longitude, setLongitude] = useState(
        coordinateText(current.location?.longitude)
    )
    const [running, setRunning] = useState<Action | null>(null)
    const [error, setError] = useState<{
        action: Action
        message: string
    } | null>(null)
    const [confirmClear, setConfirmClear] = useState(false)
    const busy = running !== null

    useEffect(() => {
        setTimezone(formTimezone(saved))
        setSearching(false)
    }, [saved])
    const matches = searching ? searchTimezones(timezone) : []
    const choosable =
        isListedTimezone(timezone) || timezone === formTimezone(saved)
    useEffect(() => {
        setLatitude(coordinateText(current.location?.latitude))
        setLongitude(coordinateText(current.location?.longitude))
    }, [current.location])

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
                throw new Error('Enter both a latitude and a longitude.')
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
                    Pick a timezone from the list.
                </Text>
            )}
            {saved.timezone === null ? (
                <Text className="text-muted-foreground text-sm">
                    Not set yet. The first timezone applies at once.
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
                    editable={!busy}
                    label="Latitude"
                    numeric
                    onChangeText={setLatitude}
                    placeholder="51.51"
                    value={latitude}
                />
                <Field
                    editable={!busy}
                    label="Longitude"
                    numeric
                    onChangeText={setLongitude}
                    placeholder="-0.13"
                    value={longitude}
                />
            </View>
            <View className="flex-row flex-wrap gap-2">
                <Button
                    busy={running === 'phone'}
                    disabled={busy}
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
                <Card className="gap-3">
                    <View className="gap-1">
                        <Text
                            accessibilityRole="header"
                            className="font-medium text-base"
                        >
                            Clear the Home location?
                        </Text>
                        <Text className="text-muted-foreground text-sm leading-relaxed">
                            The saved coordinates are deleted. Automations that
                            use sunrise or sunset skip their runs until you set
                            a location again and edit them.
                        </Text>
                    </View>
                    <View className="flex-row gap-2">
                        <Button
                            busy={running === 'clear'}
                            disabled={disabled}
                            onPress={() => void clearLocation()}
                            title={running === 'clear' ? 'Clearing…' : 'Clear'}
                            variant="destructive"
                        />
                        <Button
                            disabled={busy}
                            onPress={() => setConfirmClear(false)}
                            title="Cancel"
                            variant="ghost"
                        />
                    </View>
                </Card>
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
