import { useController, useControllerFeature } from '@nemu/controller'
import {
    currentTimezoneName,
    isListedTimezone,
    searchTimezones,
} from '@nemu/controller/timezones'
import {
    type HomeLocation,
    type HomeTimezone,
    roundCoordinate,
} from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import * as Location from 'expo-location'
import { useEffect, useState } from 'react'
import { Pressable, TextInput, View } from 'react-native'

import { useMembershipRole } from '~/components/membership-role'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage, isConnected } from '~/lib/connection'

type Loaded = { timezone: HomeTimezone; location: HomeLocation | null }

function phoneTimezone(): string {
    return currentTimezoneName(Intl.DateTimeFormat().resolvedOptions().timeZone)
}

function coordinateText(value: number | undefined): string {
    return value === undefined ? '' : String(value)
}

/** The day a pending timezone change starts, read in that timezone. */
function effectiveDay(next: NonNullable<HomeTimezone['next']>): string {
    return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeZone: next.timezone,
    }).format(new Date(next.effectiveFrom))
}

/**
 * The Home timezone and the optional Home location (NEM-415) in Settings.
 * Owners change them; Members see them. Shown only when the Controller
 * announces Automations, which are what use them.
 *
 * The session is read again on every new connection and is unknown until
 * then, so the card mounts afresh and reads both settings again after a
 * reconnect, catching pushes lost while away (NEM-438).
 */
export function HomeTimeAndPlace() {
    const supported = useControllerFeature('automations')
    const role = useMembershipRole()
    if (supported !== true || role === null) return null
    return <HomeTimeAndPlaceSection owner={role === 'owner'} />
}

function HomeTimeAndPlaceSection({ owner }: { owner: boolean }) {
    const { connection, getHomeTimezone, getHomeLocation } = useController()
    const [loaded, setLoaded] = useState<Loaded | null>(null)
    const [error, setError] = useState<string | null>(null)

    // Another Owner's change arrives as a push; read the setting again.
    useEffect(() => {
        let current = true
        const update = (change: Partial<Loaded>) => {
            if (current) setLoaded((was) => (was ? { ...was, ...change } : was))
        }
        const unsubscribe = connection.subscribeEvents((event) => {
            if (event.type === 'homeTimezoneChanged') {
                getHomeTimezone().then(
                    (timezone) => update({ timezone }),
                    () => {}
                )
            } else if (event.type === 'homeLocationChanged') {
                getHomeLocation().then(
                    (location) => update({ location }),
                    () => {}
                )
            }
        })
        return () => {
            current = false
            unsubscribe()
        }
    }, [connection, getHomeTimezone, getHomeLocation])

    useEffect(() => {
        let current = true
        Promise.all([getHomeTimezone(), getHomeLocation()]).then(
            ([timezone, location]) => {
                if (current) setLoaded({ timezone, location })
            },
            (cause) => {
                if (current)
                    setError(
                        errorMessage(cause, 'Could not read the Home settings.')
                    )
            }
        )
        return () => {
            current = false
        }
    }, [getHomeTimezone, getHomeLocation])

    return (
        <View className="gap-3">
            <Text className="font-semibold text-lg">Home time and place</Text>
            <Text className="text-muted-foreground text-sm">
                Schedules run in the Home timezone. Sunrise and sunset use the
                Home location, rounded to about 1 km. Both stay on the
                Controller.
            </Text>
            {error ? (
                <Text accessibilityRole="alert" className="text-destructive">
                    {error}
                </Text>
            ) : null}
            {loaded === null ? null : owner ? (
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

function MemberView({ loaded }: { loaded: Loaded }) {
    const { timezone, location } = loaded
    return (
        <View className="gap-2">
            <Text className="text-muted-foreground text-sm">Home timezone</Text>
            <Text>{timezone.timezone ?? 'Timezone not set'}</Text>
            <PendingChange timezone={timezone} />
            <Text className="text-muted-foreground text-sm">Home location</Text>
            <Text>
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
            <TextInput
                accessibilityLabel={label}
                autoCapitalize="none"
                autoCorrect={false}
                className={cn(
                    'h-11 rounded-sm border border-border px-3 text-foreground',
                    !editable && 'opacity-50'
                )}
                editable={editable}
                keyboardType={numeric ? 'numbers-and-punctuation' : 'default'}
                onChangeText={onChangeText}
                placeholder={placeholder}
                placeholderTextColor={colors.mutedForeground}
                value={value}
            />
        </View>
    )
}

/** The timezone the Home is heading to; the first time, the phone's own. */
function formTimezone(timezone: HomeTimezone): string {
    return timezone.next?.timezone ?? timezone.timezone ?? phoneTimezone()
}

function OwnerForm({
    current,
    onTimezone,
    onLocation,
}: {
    current: Loaded
    onTimezone: (timezone: HomeTimezone) => void
    onLocation: (location: HomeLocation | null) => void
}) {
    const { status, setHomeTimezone, setHomeLocation, clearHomeLocation } =
        useController()
    const live = isConnected(status)
    const saved = current.timezone
    const [timezone, setTimezone] = useState(() => formTimezone(saved))
    // Typing searches the list; picking a match ends the search.
    const [searching, setSearching] = useState(false)
    const [latitude, setLatitude] = useState(
        coordinateText(current.location?.latitude)
    )
    const [longitude, setLongitude] = useState(
        coordinateText(current.location?.longitude)
    )
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)

    // A saved or pushed change replaces what the form shows.
    useEffect(() => {
        setTimezone(formTimezone(saved))
        setSearching(false)
    }, [saved])
    const matches = searching ? searchTimezones(timezone) : []
    // The prefilled timezone stays saveable even when the phone names it by
    // a name neither the list nor its old names know.
    const choosable =
        isListedTimezone(timezone) || timezone === formTimezone(saved)
    useEffect(() => {
        setLatitude(coordinateText(current.location?.latitude))
        setLongitude(coordinateText(current.location?.longitude))
    }, [current.location])

    async function run(work: () => Promise<void>) {
        setBusy(true)
        setError(null)
        try {
            await work()
        } catch (cause) {
            setError(errorMessage(cause, 'That did not work.'))
        } finally {
            setBusy(false)
        }
    }

    function showLocation(location: HomeLocation | null) {
        setLatitude(coordinateText(location?.latitude))
        setLongitude(coordinateText(location?.longitude))
    }

    const saveTimezone = () =>
        run(async () => {
            onTimezone(await setHomeTimezone(timezone.trim()))
        })

    const saveLocation = () =>
        run(async () => {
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
        run(async () => {
            await clearHomeLocation()
            showLocation(null)
            onLocation(null)
        })

    const fillFromPhone = () =>
        run(async () => {
            const permission =
                await Location.requestForegroundPermissionsAsync()
            if (!permission.granted) {
                throw new Error(
                    'Allow location access in Settings, or type the coordinates.'
                )
            }
            // Approximate is enough: it is rounded to about 1 km anyway.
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
                <View className="rounded-sm border border-border">
                    {matches.map((match) => (
                        <Pressable
                            accessibilityLabel={match}
                            accessibilityRole="button"
                            className="px-3 py-2 active:bg-muted"
                            key={match}
                            onPress={() => {
                                setTimezone(match)
                                setSearching(false)
                            }}
                        >
                            <Text>{match}</Text>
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
                    disabled={disabled || !choosable}
                    onPress={() => void saveTimezone()}
                    title="Save timezone"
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
            <View className="flex-row flex-wrap gap-3">
                <Button
                    disabled={busy}
                    onPress={() => void fillFromPhone()}
                    title="Use this phone's location"
                    variant="outline"
                />
                <Button
                    disabled={disabled}
                    onPress={() => void saveLocation()}
                    title="Save location"
                />
                <Button
                    disabled={disabled}
                    onPress={() => void clearLocation()}
                    title="Clear location"
                    variant="outline"
                />
            </View>
            {error ? (
                <Text accessibilityRole="alert" className="text-destructive">
                    {error}
                </Text>
            ) : null}
        </View>
    )
}
