'use client'

import { useController, useControllerSession } from '@nemu/controller'
import {
    currentTimezoneName,
    isListedTimezone,
    searchTimezones,
} from '@nemu/controller/timezones'
import {
    type HomeLocation,
    type HomeTimezone,
    roundCoordinate,
    type SessionRole,
} from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Input } from '@nemu/ui/components/input'
import { Separator } from '@nemu/ui/components/separator'
import { LocateFixedIcon } from 'lucide-react'
import { useCallback, useEffect, useId, useState } from 'react'

type Loaded = {
    timezone: HomeTimezone
    location: HomeLocation | null
}

function browserTimezone(): string {
    return currentTimezoneName(Intl.DateTimeFormat().resolvedOptions().timeZone)
}

function failure(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

/** The day a pending timezone change starts, read in that timezone. */
function effectiveDay(next: NonNullable<HomeTimezone['next']>): string {
    return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeZone: next.timezone,
    }).format(new Date(next.effectiveFrom))
}

function coordinateText(value: number | undefined): string {
    return value === undefined ? '' : String(value)
}

/**
 * The Home timezone and the optional Home location (NEM-415). Owners change
 * them; Members see them. Shown only when the Controller announces
 * Automations, which are what use them.
 *
 * The session is read again on every new connection and is unknown until
 * then, so the card mounts afresh and reads both settings again after a
 * reconnect, catching pushes lost while away (NEM-438).
 */
export function HomeTimeAndPlace() {
    const session = useControllerSession()
    if (!session?.features.includes('automations')) return null
    return <HomeTimeAndPlaceCard role={session.role} />
}

function HomeTimeAndPlaceCard({ role }: { role: SessionRole }) {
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
            // Core says when it dropped pushes: read both again (NEM-440).
            const missed = event.type === 'homeEventsMissed'
            if (missed || event.type === 'homeTimezoneChanged') {
                getHomeTimezone().then(
                    (timezone) => update({ timezone }),
                    () => {}
                )
            }
            if (missed || event.type === 'homeLocationChanged') {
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
                if (current) setError(failure(cause))
            }
        )
        return () => {
            current = false
        }
    }, [getHomeTimezone, getHomeLocation])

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
                {error ? (
                    <p className="text-destructive text-sm" role="alert">
                        {error}
                    </p>
                ) : null}
                {loaded === null ? null : role === 'owner' ? (
                    <OwnerForm
                        current={loaded}
                        onLocation={(location) =>
                            setLoaded({ ...loaded, location })
                        }
                        onTimezone={(timezone) =>
                            setLoaded({ ...loaded, timezone })
                        }
                    />
                ) : (
                    <MemberView loaded={loaded} />
                )}
            </CardContent>
        </Card>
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

/** The timezone the Home is heading to; the first time, the browser's own. */
function formTimezone(timezone: HomeTimezone): string {
    return timezone.next?.timezone ?? timezone.timezone ?? browserTimezone()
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
    // Typing searches the list; picking a match ends the search.
    const [searching, setSearching] = useState(false)
    const [latitude, setLatitude] = useState(
        coordinateText(current.location?.latitude)
    )
    const [longitude, setLongitude] = useState(
        coordinateText(current.location?.longitude)
    )
    const [busy, setBusy] = useState<'timezone' | 'location' | null>(null)
    const [error, setError] = useState<string | null>(null)

    // A saved or pushed change replaces what the form shows.
    useEffect(() => {
        setTimezone(formTimezone(pending))
        setSearching(false)
    }, [pending])
    const matches = searching ? searchTimezones(timezone) : []
    // The prefilled timezone stays saveable even when the browser names it
    // by a name neither the list nor its old names know.
    const choosable =
        isListedTimezone(timezone) || timezone === formTimezone(pending)

    const run = useCallback(
        async (what: 'timezone' | 'location', work: () => Promise<void>) => {
            setBusy(what)
            setError(null)
            try {
                await work()
            } catch (cause) {
                setError(failure(cause))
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
        run('location', async () => {
            await clearHomeLocation()
            showLocation(null)
            onLocation(null)
        })

    const fillFromBrowser = () => {
        if (!navigator.geolocation) {
            setError("This browser can't share its location.")
            return
        }
        setError(null)
        navigator.geolocation.getCurrentPosition(
            ({ coords }) =>
                showLocation({
                    latitude: roundCoordinate(coords.latitude),
                    longitude: roundCoordinate(coords.longitude),
                }),
            (cause) => setError(cause.message || 'Location unavailable.'),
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
                    >
                        Save timezone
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
                        Use this browser's location
                    </Button>
                    <Button
                        disabled={busy !== null}
                        onClick={() => void saveLocation()}
                        size="sm"
                    >
                        Save location
                    </Button>
                    <Button
                        disabled={busy !== null}
                        onClick={() => void clearLocation()}
                        size="sm"
                        variant="ghost"
                    >
                        Clear location
                    </Button>
                </div>
            </div>
            {error ? (
                <p className="text-destructive text-sm" role="alert">
                    {error}
                </p>
            ) : null}
        </>
    )
}
