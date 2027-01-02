import {
    failureTitle,
    homeTimeAndPlaceCopy,
    useController,
} from '@nemu/controller'
import {
    coordinateText,
    formTimezone,
    type HomeTimeAndPlace,
    useHomeTimeAndPlace,
} from '@nemu/controller/home-time-and-place'
import { isListedTimezone, searchTimezones } from '@nemu/controller/timezones'
import { roundCoordinate } from '@nemu/protocol'
import * as Location from 'expo-location'
import { LocateFixed } from 'lucide-react-native'
import { type ReactNode, useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, View } from 'react-native'

import { ControllerSheet } from '~/components/controller-sheet'
import { Field } from '~/components/field'
import { PendingChange } from '~/components/home-time-and-place'
import { useLastKnownRole } from '~/components/membership-role'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { errorMessage, isConnected } from '~/lib/connection'
import { useOnReconnect } from '~/lib/use-on-reconnect'

export function HomeTimezoneSheet({ onClose }: { onClose: () => void }) {
    return (
        <HomeValueSheet
            onClose={onClose}
            title={homeTimeAndPlaceCopy.changeTimezone}
        >
            {(saved) => <TimezoneForm onSaved={onClose} saved={saved} />}
        </HomeValueSheet>
    )
}

export function HomeLocationSheet({ onClose }: { onClose: () => void }) {
    return (
        <HomeValueSheet
            onClose={onClose}
            title={homeTimeAndPlaceCopy.changeLocation}
        >
            {(saved) => <LocationForm onSaved={onClose} saved={saved} />}
        </HomeValueSheet>
    )
}

function HomeValueSheet({
    title,
    onClose,
    children,
}: {
    title: string
    onClose: () => void
    children: (saved: HomeTimeAndPlace) => ReactNode
}) {
    const live = isConnected(useController().status)
    const role = useLastKnownRole()
    const { loaded, error, reload } = useHomeTimeAndPlace()
    useOnReconnect(reload)
    const ready = loaded !== null && role !== null

    return (
        <ControllerSheet
            missing={ready ? undefined : homeTimeAndPlaceCopy.title}
            onClose={onClose}
            title={title}
        >
            {role === 'member' ? (
                <Text className="text-muted-foreground text-sm">
                    {homeTimeAndPlaceCopy.ownersOnly}
                </Text>
            ) : ready ? (
                children(loaded)
            ) : !live ? null : error ? (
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
            )}
        </ControllerSheet>
    )
}

type Failure = { title: string; message: string }

function FailureNotice({ failure }: { failure: Failure | null }) {
    return failure ? (
        <Notice
            description={failure.message}
            title={failure.title}
            tone="destructive"
        />
    ) : null
}

function TimezoneForm({
    saved: { timezone: saved },
    onSaved,
}: {
    saved: HomeTimeAndPlace
    onSaved: () => void
}) {
    const { status, setHomeTimezone } = useController()
    const savedTimezone = formTimezone(saved)
    const [timezone, setTimezone] = useState(savedTimezone)
    const [searching, setSearching] = useState(false)
    const [saving, setSaving] = useState(false)
    const [failure, setFailure] = useState<Failure | null>(null)
    const matches = searching ? searchTimezones(timezone) : []
    const choosable = isListedTimezone(timezone) || timezone === savedTimezone

    useEffect(() => {
        setTimezone(savedTimezone)
        setSearching(false)
    }, [savedTimezone])

    async function save() {
        setSaving(true)
        setFailure(null)
        try {
            await setHomeTimezone(timezone.trim())
            onSaved()
        } catch (cause) {
            setFailure({
                title: failureTitle.saveTimezone,
                message: errorMessage(cause, ''),
            })
        } finally {
            setSaving(false)
        }
    }

    return (
        <View className="gap-3">
            {saved.timezone === null ? (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {homeTimeAndPlaceCopy.firstTimezone} This phone’s timezone
                    is filled in: check it, then save.
                </Text>
            ) : (
                <PendingChange timezone={saved} />
            )}
            <Field
                autoCapitalize="none"
                autoCorrect={false}
                editable={!saving}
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
            <View className="flex-row">
                <Button
                    busy={saving}
                    disabled={saving || !isConnected(status) || !choosable}
                    onPress={() => void save()}
                    title={saving ? 'Saving…' : 'Save timezone'}
                />
            </View>
            <FailureNotice failure={failure} />
        </View>
    )
}

function LocationForm({
    saved: { location: saved },
    onSaved,
}: {
    saved: HomeTimeAndPlace
    onSaved: () => void
}) {
    const { status, setHomeLocation } = useController()
    const savedLatitude = coordinateText(saved?.latitude)
    const savedLongitude = coordinateText(saved?.longitude)
    const [latitude, setLatitude] = useState(savedLatitude)
    const [longitude, setLongitude] = useState(savedLongitude)
    const [running, setRunning] = useState<'save' | 'phone' | null>(null)
    const [failure, setFailure] = useState<Failure | null>(null)
    const busy = running !== null

    useEffect(() => {
        setLatitude(savedLatitude)
        setLongitude(savedLongitude)
    }, [savedLatitude, savedLongitude])

    async function run(
        action: 'save' | 'phone',
        title: string,
        work: () => Promise<void>
    ) {
        setRunning(action)
        setFailure(null)
        try {
            await work()
        } catch (cause) {
            setFailure({ title, message: errorMessage(cause, '') })
        } finally {
            setRunning(null)
        }
    }

    const save = () =>
        run('save', failureTitle.saveLocation, async () => {
            if (latitude.trim() === '' || longitude.trim() === '') {
                throw new Error(homeTimeAndPlaceCopy.bothCoordinates)
            }
            await setHomeLocation({
                latitude: roundCoordinate(Number(latitude)),
                longitude: roundCoordinate(Number(longitude)),
            })
            onSaved()
        })

    const fillFromPhone = () =>
        run('phone', failureTitle.findThisAccessClient('phone'), async () => {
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
            setLatitude(coordinateText(roundCoordinate(coords.latitude)))
            setLongitude(coordinateText(roundCoordinate(coords.longitude)))
        })

    return (
        <View className="gap-3">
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
                    busy={running === 'save'}
                    disabled={busy || !isConnected(status)}
                    onPress={() => void save()}
                    title={running === 'save' ? 'Saving…' : 'Save location'}
                />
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
            </View>
            <FailureNotice failure={failure} />
        </View>
    )
}
