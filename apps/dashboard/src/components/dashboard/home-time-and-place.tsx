'use client'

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
    type HomeTimeAndPlace as Loaded,
    useHomeTimeAndPlace,
} from '@nemu/controller/home-time-and-place'
import { isListedTimezone, searchTimezones } from '@nemu/controller/timezones'
import {
    type HomeLocation,
    type HomeTimezone,
    roundCoordinate,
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
import { Notice } from '@nemu/ui/components/notice'
import { Separator } from '@nemu/ui/components/separator'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { cn } from '@nemu/ui/lib/utils'
import { LocateFixedIcon } from 'lucide-react'
import { useCallback, useEffect, useId, useState } from 'react'
import { ConfirmButton } from '~/components/confirm-button'
import { LoadFailed, TryAgain } from '~/components/states'
import { useLastKnownSession } from '~/lib/use-last-known'
import { useConnected, useOnReconnect } from '~/lib/use-on-reconnect'

function failure(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

export function HomeTimeAndPlace() {
    const session = useLastKnownSession()
    if (!session?.features.includes('automations')) return null
    return <TimeAndPlace owner={session.role === 'owner'} />
}

function TimeAndPlace({ owner }: { owner: boolean }) {
    const connected = useConnected()
    const { loaded, error, reload, setLoaded } = useHomeTimeAndPlace()
    useOnReconnect(reload)
    if (loaded === null && !connected) return null

    return (
        <Card>
            <CardHeader>
                <CardTitle>{homeTimeAndPlaceCopy.title}</CardTitle>
                <CardDescription>
                    {homeTimeAndPlaceCopy.description}
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                {loaded === null ? (
                    error ? (
                        <LoadFailed
                            error={failure(error)}
                            onRetry={reload}
                            title={failureTitle.loadHomeTimeAndPlace}
                        />
                    ) : (
                        <Skeleton className="h-24 w-full" />
                    )
                ) : (
                    <>
                        {error && connected ? (
                            <Notice
                                action={<TryAgain onClick={reload} />}
                                description={`${STALE_VALUES} ${failure(error)}`}
                                title={failureTitle.refreshHomeTimeAndPlace}
                                tone="destructive"
                            />
                        ) : null}
                        {owner ? (
                            <OwnerForm
                                connected={connected}
                                current={loaded}
                                onLocation={(location) =>
                                    setLoaded((was) =>
                                        was ? { ...was, location } : was
                                    )
                                }
                                onTimezone={(timezone) =>
                                    setLoaded((was) =>
                                        was ? { ...was, timezone } : was
                                    )
                                }
                            />
                        ) : (
                            <MemberView
                                loaded={loaded}
                                stale={!connected || error !== null}
                            />
                        )}
                    </>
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

function MemberView({ loaded, stale }: { loaded: Loaded; stale: boolean }) {
    const { timezone, location } = loaded
    const valueClass = cn(
        'font-medium text-sm',
        stale && 'text-muted-foreground'
    )
    return (
        <>
            <div className="space-y-1">
                <p className="text-muted-foreground text-xs">Home timezone</p>
                <p className={valueClass}>
                    {timezone.timezone ?? homeTimeAndPlaceCopy.noTimezone}
                </p>
                <PendingChange timezone={timezone} />
            </div>
            <div className="space-y-1">
                <p className="text-muted-foreground text-xs">Home location</p>
                <p className={valueClass}>
                    {location
                        ? `${location.latitude}, ${location.longitude}`
                        : homeTimeAndPlaceCopy.noLocation}
                </p>
            </div>
            <p className="text-muted-foreground text-xs">
                {homeTimeAndPlaceCopy.ownersOnly}
            </p>
        </>
    )
}

type Action = 'timezone' | 'location' | 'clear' | 'browser'

const FAILED: Record<Action, string> = {
    timezone: failureTitle.saveTimezone,
    location: failureTitle.saveLocation,
    clear: failureTitle.clearLocation,
    browser: failureTitle.findThisAccessClient('browser'),
}

function browserLocation(): Promise<HomeLocation> {
    return new Promise((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(
            ({ coords }) =>
                resolve({
                    latitude: roundCoordinate(coords.latitude),
                    longitude: roundCoordinate(coords.longitude),
                }),
            (cause) =>
                reject(
                    new Error(cause.message || 'The browser didn’t return one.')
                ),
            { enableHighAccuracy: false, maximumAge: 600_000 }
        )
    )
}

function OwnerForm({
    current,
    connected,
    onTimezone,
    onLocation,
}: {
    current: Loaded
    connected: boolean
    onTimezone: (timezone: HomeTimezone) => void
    onLocation: (location: HomeLocation | null) => void
}) {
    const { setHomeTimezone, setHomeLocation, clearHomeLocation } =
        useController()
    const ids = useId()
    const pending = current.timezone
    const savedTimezone = formTimezone(pending)
    const savedLatitude = coordinateText(current.location?.latitude)
    const savedLongitude = coordinateText(current.location?.longitude)
    const [timezone, setTimezone] = useState(savedTimezone)
    const [searching, setSearching] = useState(false)
    const [latitude, setLatitude] = useState(savedLatitude)
    const [longitude, setLongitude] = useState(savedLongitude)
    const [busy, setBusy] = useState<Action | null>(null)
    const [error, setError] = useState<{
        action: Action
        message: string
    } | null>(null)

    useEffect(() => {
        setTimezone(savedTimezone)
        setSearching(false)
    }, [savedTimezone])
    const matches = searching ? searchTimezones(timezone) : []
    const choosable = isListedTimezone(timezone) || timezone === savedTimezone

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
        setLatitude(savedLatitude)
        setLongitude(savedLongitude)
    }, [savedLatitude, savedLongitude])

    const saveLocation = () =>
        run('location', async () => {
            const lat = Number(latitude)
            const lon = Number(longitude)
            if (latitude.trim() === '' || longitude.trim() === '') {
                throw new Error(homeTimeAndPlaceCopy.bothCoordinates)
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

    const fillFromBrowser = () =>
        run('browser', async () => {
            if (!navigator.geolocation) {
                throw new Error('This browser can’t share its location.')
            }
            showLocation(await browserLocation())
        })

    const disabled = busy !== null || !connected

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
                        busy={busy === 'timezone'}
                        disabled={disabled || !choosable}
                        onClick={() => void saveTimezone()}
                        size="sm"
                        variant="outline"
                    >
                        {busy === 'timezone' ? 'Saving…' : 'Save timezone'}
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
                        {homeTimeAndPlaceCopy.pickTimezone}
                    </p>
                )}
                {pending.timezone === null ? (
                    <p className="text-muted-foreground text-xs">
                        {homeTimeAndPlaceCopy.firstTimezone}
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
                        busy={busy === 'browser'}
                        disabled={busy !== null}
                        onClick={() => void fillFromBrowser()}
                        size="sm"
                        variant="outline"
                    >
                        <LocateFixedIcon data-icon="inline-start" />
                        {busy === 'browser'
                            ? 'Finding this browser…'
                            : 'Use this browser’s location'}
                    </Button>
                    <Button
                        busy={busy === 'location'}
                        disabled={disabled}
                        onClick={() => void saveLocation()}
                        size="sm"
                        variant="outline"
                    >
                        {busy === 'location' ? 'Saving…' : 'Save location'}
                    </Button>
                    <ConfirmButton
                        busy={busy === 'clear'}
                        confirmation={CLEAR_LOCATION_CONFIRMATION}
                        disabled={disabled || current.location === null}
                        onConfirm={() => void clearLocation()}
                        variant="ghost"
                    >
                        Clear location
                    </ConfirmButton>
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
