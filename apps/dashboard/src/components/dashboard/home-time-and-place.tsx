'use client'

import { useController, useControllerSession } from '@nemu/controller'
import {
    coordinateText,
    effectiveDay,
    formTimezone,
    type HomeTimeAndPlace as Loaded,
    useHomeTimeAndPlace,
} from '@nemu/controller/home-time-and-place'
import { isListedTimezone, searchTimezones } from '@nemu/controller/timezones'
import {
    type HomeLocation,
    type HomeTimezone,
    roundCoordinate,
    type SessionRole,
} from '@nemu/protocol'
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
} from '@nemu/ui/components/alert-dialog'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { Separator } from '@nemu/ui/components/separator'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { LoaderCircleIcon, LocateFixedIcon } from 'lucide-react'
import { useCallback, useEffect, useId, useState } from 'react'

function failure(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

export function HomeTimeAndPlace() {
    const session = useControllerSession()
    const [attempt, setAttempt] = useState(0)
    if (!session?.features.includes('automations')) return null
    return (
        <Card>
            <CardHeader>
                <CardTitle>Home time and place</CardTitle>
                <CardDescription>
                    Schedules run in the Home timezone. Sunrise and sunset use
                    the Home location, rounded to about 1 km. Both stay on the
                    Controller.
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                <TimeAndPlace
                    key={attempt}
                    onRetry={() => setAttempt((was) => was + 1)}
                    role={session.role}
                />
            </CardContent>
        </Card>
    )
}

function TimeAndPlace({
    role,
    onRetry,
}: {
    role: SessionRole
    onRetry: () => void
}) {
    const { loaded, error, setLoaded } = useHomeTimeAndPlace()

    if (error) {
        return (
            <Notice
                action={
                    <Button onClick={onRetry} size="sm" variant="outline">
                        Try again
                    </Button>
                }
                description={failure(error)}
                title="Couldn’t load the Home time and place"
                tone="destructive"
            />
        )
    }
    if (loaded === null) return <Skeleton className="h-24 w-full" />
    return role === 'owner' ? (
        <OwnerForm
            current={loaded}
            onLocation={(location) => setLoaded({ ...loaded, location })}
            onTimezone={(timezone) => setLoaded({ ...loaded, timezone })}
        />
    ) : (
        <MemberView loaded={loaded} />
    )
}

function Saving() {
    return (
        <>
            <LoaderCircleIcon
                className="animate-spin"
                data-icon="inline-start"
            />
            Saving…
        </>
    )
}

function PendingChange({ timezone }: { timezone: HomeTimezone }) {
    if (!timezone.next) return null
    return (
        <p className="text-muted-foreground text-xs">
            Changes to {timezone.next.timezone} at midnight on{' '}
            {effectiveDay(timezone.next)}.
        </p>
    )
}

function MemberView({ loaded }: { loaded: Loaded }) {
    const { timezone, location } = loaded
    return (
        <>
            <div className="space-y-1">
                <p className="text-muted-foreground text-xs">Home timezone</p>
                <p className="font-medium text-sm">
                    {timezone.timezone ?? 'Timezone not set'}
                </p>
                <PendingChange timezone={timezone} />
            </div>
            <div className="space-y-1">
                <p className="text-muted-foreground text-xs">Home location</p>
                <p className="font-medium text-sm">
                    {location
                        ? `${location.latitude}, ${location.longitude}`
                        : 'Location not set'}
                </p>
            </div>
            <p className="text-muted-foreground text-xs">
                Only Owners can change these.
            </p>
        </>
    )
}

type Action = 'timezone' | 'location' | 'clear' | 'browser'

const FAILED: Record<Action, string> = {
    timezone: 'Couldn’t save the timezone',
    location: 'Couldn’t save the location',
    clear: 'Couldn’t clear the location',
    browser: 'Couldn’t use this browser’s location',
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
    const { setHomeTimezone, setHomeLocation, clearHomeLocation } =
        useController()
    const ids = useId()
    const pending = current.timezone
    const [timezone, setTimezone] = useState(() => formTimezone(pending))
    const [searching, setSearching] = useState(false)
    const [latitude, setLatitude] = useState(
        coordinateText(current.location?.latitude)
    )
    const [longitude, setLongitude] = useState(
        coordinateText(current.location?.longitude)
    )
    const [busy, setBusy] = useState<Action | null>(null)
    const [error, setError] = useState<{
        action: Action
        message: string
    } | null>(null)

    useEffect(() => {
        setTimezone(formTimezone(pending))
        setSearching(false)
    }, [pending])
    const matches = searching ? searchTimezones(timezone) : []
    const choosable =
        isListedTimezone(timezone) || timezone === formTimezone(pending)

    const run = useCallback(
        async (action: Action, work: () => Promise<void>) => {
            setBusy(action)
            setError(null)
            try {
                await work()
            } catch (cause) {
                setError({ action, message: failure(cause) })
            } finally {
                setBusy(null)
            }
        },
        []
    )

    const saveTimezone = () =>
        run('timezone', async () => {
            onTimezone(await setHomeTimezone(timezone.trim()))
        })

    const showLocation = (location: HomeLocation | null) => {
        setLatitude(coordinateText(location?.latitude))
        setLongitude(coordinateText(location?.longitude))
    }

    useEffect(() => {
        setLatitude(coordinateText(current.location?.latitude))
        setLongitude(coordinateText(current.location?.longitude))
    }, [current.location])

    const saveLocation = () =>
        run('location', async () => {
            const lat = Number(latitude)
            const lon = Number(longitude)
            if (latitude.trim() === '' || longitude.trim() === '') {
                throw new Error('Enter both a latitude and a longitude.')
            }
            const saved = await setHomeLocation({
                latitude: roundCoordinate(lat),
                longitude: roundCoordinate(lon),
            })
            showLocation(saved)
            onLocation(saved)
        })

    const clearLocation = () =>
        run('clear', async () => {
            await clearHomeLocation()
            showLocation(null)
            onLocation(null)
        })

    const fillFromBrowser = () => {
        if (!navigator.geolocation) {
            setError({
                action: 'browser',
                message: 'This browser can’t share its location.',
            })
            return
        }
        setError(null)
        navigator.geolocation.getCurrentPosition(
            ({ coords }) =>
                showLocation({
                    latitude: roundCoordinate(coords.latitude),
                    longitude: roundCoordinate(coords.longitude),
                }),
            (cause) =>
                setError({
                    action: 'browser',
                    message: cause.message || 'The browser didn’t return one.',
                }),
            { enableHighAccuracy: false, maximumAge: 600_000 }
        )
    }

    return (
        <>
            <div className="space-y-2">
                <label
                    className="font-medium text-sm"
                    htmlFor={`${ids}-timezone`}
                >
                    Home timezone
                </label>
                <div className="flex gap-2">
                    <Input
                        autoComplete="off"
                        id={`${ids}-timezone`}
                        onChange={(event) => {
                            setTimezone(event.target.value)
                            setSearching(true)
                        }}
                        placeholder="Search, e.g. London"
                        value={timezone}
                    />
                    <Button
                        disabled={busy !== null || !choosable}
                        onClick={() => void saveTimezone()}
                        size="sm"
                        variant="outline"
                    >
                        {busy === 'timezone' ? <Saving /> : 'Save timezone'}
                    </Button>
                </div>
                {matches.length > 0 ? (
                    <ul
                        aria-label="Matching timezones"
                        className="max-h-64 overflow-y-auto rounded-sm border"
                    >
                        {matches.map((match) => (
                            <li key={match}>
                                <button
                                    className="w-full px-3 py-2 text-left text-sm hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
                                    onClick={() => {
                                        setTimezone(match)
                                        setSearching(false)
                                    }}
                                    type="button"
                                >
                                    {match}
                                </button>
                            </li>
                        ))}
                    </ul>
                ) : null}
                {choosable ? null : (
                    <p className="text-muted-foreground text-xs">
                        Pick a timezone from the list.
                    </p>
                )}
                {pending.timezone === null ? (
                    <p className="text-muted-foreground text-xs">
                        Not set yet. The first timezone applies at once.
                    </p>
                ) : (
                    <PendingChange timezone={pending} />
                )}
            </div>
            <Separator />
            <div className="space-y-2">
                <p className="font-medium text-sm">Home location</p>
                <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                        <label
                            className="text-muted-foreground text-xs"
                            htmlFor={`${ids}-latitude`}
                        >
                            Latitude
                        </label>
                        <Input
                            id={`${ids}-latitude`}
                            inputMode="decimal"
                            onChange={(event) =>
                                setLatitude(event.target.value)
                            }
                            placeholder="51.51"
                            value={latitude}
                        />
                    </div>
                    <div className="space-y-1">
                        <label
                            className="text-muted-foreground text-xs"
                            htmlFor={`${ids}-longitude`}
                        >
                            Longitude
                        </label>
                        <Input
                            id={`${ids}-longitude`}
                            inputMode="decimal"
                            onChange={(event) =>
                                setLongitude(event.target.value)
                            }
                            placeholder="-0.13"
                            value={longitude}
                        />
                    </div>
                </div>
                <div className="flex flex-wrap gap-2">
                    <Button
                        onClick={fillFromBrowser}
                        size="sm"
                        variant="outline"
                    >
                        <LocateFixedIcon data-icon="inline-start" />
                        Use this browser’s location
                    </Button>
                    <Button
                        disabled={busy !== null}
                        onClick={() => void saveLocation()}
                        size="sm"
                        variant="outline"
                    >
                        {busy === 'location' ? <Saving /> : 'Save location'}
                    </Button>
                    <AlertDialog>
                        <AlertDialogTrigger asChild>
                            <Button
                                disabled={
                                    busy !== null || current.location === null
                                }
                                size="sm"
                                variant="ghost"
                            >
                                {busy === 'clear'
                                    ? 'Clearing…'
                                    : 'Clear location'}
                            </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                            <AlertDialogHeader>
                                <AlertDialogTitle>
                                    Clear the Home location?
                                </AlertDialogTitle>
                                <AlertDialogDescription>
                                    The saved coordinates are deleted.
                                    Automations that use sunrise or sunset skip
                                    their runs until you set a location again
                                    and edit them.
                                </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                                <AlertDialogCancel>Cancel</AlertDialogCancel>
                                <AlertDialogAction
                                    onClick={() => void clearLocation()}
                                    variant="destructive"
                                >
                                    Clear
                                </AlertDialogAction>
                            </AlertDialogFooter>
                        </AlertDialogContent>
                    </AlertDialog>
                </div>
            </div>
            {error ? (
                <Notice
                    description={error.message}
                    title={FAILED[error.action]}
                    tone="destructive"
                />
            ) : null}
        </>
    )
}
