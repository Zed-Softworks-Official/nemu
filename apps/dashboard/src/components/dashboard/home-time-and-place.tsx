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
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { cn } from '@nemu/ui/lib/utils'
import { LocateFixedIcon } from 'lucide-react'
import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { TextInput } from '~/components/automations/form-controls'
import { ConfirmButton } from '~/components/confirm-button'
import { EditDialog } from '~/components/dashboard/edit-dialog'
import { SettingsSection } from '~/components/dashboard/settings-section'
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
        <SettingsSection
            description={homeTimeAndPlaceCopy.description}
            title={homeTimeAndPlaceCopy.title}
        >
            <div className="space-y-6">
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
                            <OwnerView
                                loaded={loaded}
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
                                stale={!connected || error !== null}
                            />
                        ) : (
                            <>
                                <Values
                                    loaded={loaded}
                                    stale={!connected || error !== null}
                                />
                                <p className="text-muted-foreground text-xs">
                                    {homeTimeAndPlaceCopy.ownersOnly}
                                </p>
                            </>
                        )}
                    </>
                )}
            </div>
        </SettingsSection>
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

function Values({
    loaded,
    stale,
    timezoneActions,
    locationActions,
}: {
    loaded: Loaded
    stale: boolean
    timezoneActions?: ReactNode
    locationActions?: ReactNode
}) {
    const { timezone, location } = loaded
    return (
        <>
            <Value
                actions={timezoneActions}
                label="Home timezone"
                stale={stale}
                value={timezone.timezone ?? homeTimeAndPlaceCopy.noTimezone}
            >
                <PendingChange timezone={timezone} />
            </Value>
            <Value
                actions={locationActions}
                label="Home location"
                stale={stale}
                value={
                    location
                        ? `${location.latitude}, ${location.longitude}`
                        : homeTimeAndPlaceCopy.noLocation
                }
            />
        </>
    )
}

function Value({
    label,
    value,
    stale,
    actions,
    children,
}: {
    label: string
    value: string
    stale: boolean
    actions: ReactNode
    children?: ReactNode
}) {
    return (
        <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-1">
                <p className="text-muted-foreground text-xs">{label}</p>
                <p
                    className={cn(
                        'break-words font-medium text-sm tabular-nums',
                        stale && 'text-muted-foreground'
                    )}
                >
                    {value}
                </p>
                {children}
            </div>
            {actions ? (
                <div className="flex flex-wrap gap-2">{actions}</div>
            ) : null}
        </div>
    )
}

function OwnerView({
    loaded,
    stale,
    onTimezone,
    onLocation,
}: {
    loaded: Loaded
    stale: boolean
    onTimezone: (timezone: HomeTimezone) => void
    onLocation: (location: HomeLocation | null) => void
}) {
    const { clearHomeLocation } = useController()
    const [clearing, setClearing] = useState(false)
    const [clearError, setClearError] = useState<string | null>(null)

    async function clearLocation() {
        setClearing(true)
        setClearError(null)
        try {
            await clearHomeLocation()
            onLocation(null)
        } catch (cause) {
            setClearError(failure(cause))
        } finally {
            setClearing(false)
        }
    }

    return (
        <>
            <Values
                loaded={loaded}
                locationActions={
                    <>
                        <LocationDialog
                            disabled={stale || clearing}
                            location={loaded.location}
                            onLocation={onLocation}
                        />
                        <ConfirmButton
                            busy={clearing}
                            confirmation={CLEAR_LOCATION_CONFIRMATION}
                            disabled={stale || loaded.location === null}
                            onConfirm={() => void clearLocation()}
                            variant="ghost"
                        >
                            Clear location
                        </ConfirmButton>
                    </>
                }
                stale={stale}
                timezoneActions={
                    <TimezoneDialog
                        disabled={stale}
                        onTimezone={onTimezone}
                        timezone={loaded.timezone}
                    />
                }
            />
            {clearError ? (
                <Notice
                    description={clearError}
                    title={failureTitle.clearLocation}
                    tone="destructive"
                />
            ) : null}
        </>
    )
}

function TimezoneDialog({
    timezone,
    disabled,
    onTimezone,
}: {
    timezone: HomeTimezone
    disabled: boolean
    onTimezone: (timezone: HomeTimezone) => void
}) {
    const { setHomeTimezone } = useController()
    const saved = formTimezone(timezone)
    const choosable = (draft: string) =>
        isListedTimezone(draft) || draft === saved
    return (
        <EditDialog
            action="Save timezone"
            canSave={choosable}
            description="Schedules run in the Home timezone."
            failed={failureTitle.saveTimezone}
            onSave={async (draft) =>
                onTimezone(await setHomeTimezone(draft.trim()))
            }
            saved={saved}
            title={homeTimeAndPlaceCopy.changeTimezone}
            trigger={
                <Button disabled={disabled} size="sm" variant="outline">
                    {homeTimeAndPlaceCopy.changeTimezone}
                </Button>
            }
        >
            {(draft, setDraft, saving) => (
                <div className="space-y-2">
                    <TimezoneSearch
                        disabled={saving}
                        onChange={setDraft}
                        value={draft}
                    />
                    {choosable(draft) ? null : (
                        <p className="text-muted-foreground text-xs">
                            {homeTimeAndPlaceCopy.pickTimezone}
                        </p>
                    )}
                    {timezone.timezone === null ? (
                        <p className="text-muted-foreground text-xs">
                            {homeTimeAndPlaceCopy.firstTimezone}
                        </p>
                    ) : (
                        <PendingChange timezone={timezone} />
                    )}
                </div>
            )}
        </EditDialog>
    )
}

function TimezoneSearch({
    value,
    disabled,
    onChange,
}: {
    value: string
    disabled: boolean
    onChange: (timezone: string) => void
}) {
    const id = useId()
    const input = useRef<HTMLInputElement>(null)
    const [searching, setSearching] = useState(false)
    const matches = searching ? searchTimezones(value) : []
    return (
        <>
            <label className="block font-medium text-sm" htmlFor={id}>
                Home timezone
            </label>
            <Input
                autoComplete="off"
                disabled={disabled}
                id={id}
                onChange={(event) => {
                    onChange(event.target.value)
                    setSearching(true)
                }}
                placeholder="Search, e.g. London"
                ref={input}
                value={value}
            />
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
                                    onChange(match)
                                    setSearching(false)
                                    input.current?.focus()
                                }}
                                type="button"
                            >
                                {match}
                            </button>
                        </li>
                    ))}
                </ul>
            ) : null}
        </>
    )
}

type Coordinates = { latitude: string; longitude: string }

function coordinates(location: HomeLocation | null): Coordinates {
    return {
        latitude: coordinateText(location?.latitude),
        longitude: coordinateText(location?.longitude),
    }
}

function LocationDialog({
    location,
    disabled,
    onLocation,
}: {
    location: HomeLocation | null
    disabled: boolean
    onLocation: (location: HomeLocation) => void
}) {
    const { setHomeLocation } = useController()
    const [finding, setFinding] = useState(false)
    return (
        <EditDialog
            action="Save location"
            canSave={() => !finding}
            description="Sunrise and sunset use the Home location, rounded to about 1 km."
            failed={failureTitle.saveLocation}
            onSave={async ({ latitude, longitude }) => {
                if (latitude.trim() === '' || longitude.trim() === '') {
                    throw new Error(homeTimeAndPlaceCopy.bothCoordinates)
                }
                onLocation(
                    await setHomeLocation({
                        latitude: roundCoordinate(Number(latitude)),
                        longitude: roundCoordinate(Number(longitude)),
                    })
                )
            }}
            saved={coordinates(location)}
            title={homeTimeAndPlaceCopy.changeLocation}
            trigger={
                <Button disabled={disabled} size="sm" variant="outline">
                    {homeTimeAndPlaceCopy.changeLocation}
                </Button>
            }
        >
            {(draft, setDraft, saving) => (
                <LocationFields
                    disabled={saving}
                    finding={finding}
                    onChange={setDraft}
                    onFinding={setFinding}
                    value={draft}
                />
            )}
        </EditDialog>
    )
}

function browserLocation(): Promise<HomeLocation> {
    return new Promise((resolve, reject) => {
        if (!navigator.geolocation) {
            reject(new Error('This browser can’t share its location.'))
            return
        }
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
    })
}

function LocationFields({
    value,
    disabled,
    finding,
    onChange,
    onFinding,
}: {
    value: Coordinates
    disabled: boolean
    finding: boolean
    onChange: (value: Coordinates) => void
    onFinding: (finding: boolean) => void
}) {
    const [error, setError] = useState<string | null>(null)
    const onScreen = useRef(false)
    useEffect(() => {
        onScreen.current = true
        return () => {
            onScreen.current = false
            onFinding(false)
        }
    }, [onFinding])

    async function fillFromBrowser() {
        onFinding(true)
        setError(null)
        try {
            const found = await browserLocation()
            if (onScreen.current) onChange(coordinates(found))
        } catch (cause) {
            setError(failure(cause))
        } finally {
            if (onScreen.current) onFinding(false)
        }
    }

    return (
        <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
                <TextInput
                    disabled={disabled}
                    inputMode="decimal"
                    label="Latitude"
                    onChange={(latitude) => onChange({ ...value, latitude })}
                    placeholder="51.51"
                    value={value.latitude}
                />
                <TextInput
                    disabled={disabled}
                    inputMode="decimal"
                    label="Longitude"
                    onChange={(longitude) => onChange({ ...value, longitude })}
                    placeholder="-0.13"
                    value={value.longitude}
                />
            </div>
            <Button
                busy={finding}
                disabled={disabled || finding}
                onClick={() => void fillFromBrowser()}
                size="sm"
                type="button"
                variant="outline"
            >
                <LocateFixedIcon data-icon="inline-start" />
                {finding
                    ? 'Finding this browser…'
                    : 'Use this browser’s location'}
            </Button>
            {error ? (
                <Notice
                    description={error}
                    title={failureTitle.findThisAccessClient('browser')}
                    tone="destructive"
                />
            ) : null}
        </div>
    )
}
