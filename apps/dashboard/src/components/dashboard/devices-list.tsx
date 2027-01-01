'use client'

import { useCapabilityState, useController, useDevices } from '@nemu/controller'
import { Badge } from '@nemu/ui/components/badge'
import { Button } from '@nemu/ui/components/button'
import { Card, CardContent } from '@nemu/ui/components/card'
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@nemu/ui/components/dropdown-menu'
import {
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import {
    ArrowUpRightIcon,
    LampIcon,
    ListFilterIcon,
    PlusIcon,
    RefreshCwIcon,
    SearchIcon,
    SearchXIcon,
    ServerOffIcon,
    TriangleAlertIcon,
} from 'lucide-react'
import Link from 'next/link'
import { type ReactNode, useDeferredValue, useMemo, useState } from 'react'
import {
    type DeviceCategory,
    getCategoryLabel,
    presentDevice,
} from '~/lib/device-presentation'
import { DeviceIcon } from './device-icon'

type StatusFilter = 'all' | 'online' | 'offline'
type CategoryFilter = 'all' | DeviceCategory

const categories: DeviceCategory[] = ['light', 'climate', 'sensor', 'outlet']

export function DevicesList() {
    const { devices, error, refresh, status } = useDevices()
    const { view } = useCapabilityState()
    const { reprobe } = useController()
    const [query, setQuery] = useState('')
    const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
    const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all')
    const deferredQuery = useDeferredValue(query)

    const presentedDevices = useMemo(
        () =>
            devices?.map((device) => presentDevice(device, view?.capabilities)),
        [devices, view]
    )
    const filteredDevices = useMemo(() => {
        const normalizedQuery = deferredQuery.trim().toLowerCase()

        return (presentedDevices ?? []).filter((device) => {
            const matchesSearch =
                normalizedQuery.length === 0 ||
                [device.name, device.type, device.model, device.id].some(
                    (value) => value?.toLowerCase().includes(normalizedQuery)
                )
            const matchesStatus =
                statusFilter === 'all' ||
                device.online === (statusFilter === 'online')
            const matchesCategory =
                categoryFilter === 'all' || device.category === categoryFilter

            return matchesSearch && matchesStatus && matchesCategory
        })
    }, [presentedDevices, deferredQuery, statusFilter, categoryFilter])

    const stale =
        error !== null || (status.mode !== 'lan' && status.mode !== 'relay')
    const activeFilterCount =
        Number(statusFilter !== 'all') + Number(categoryFilter !== 'all')
    const hasFilters =
        query.length > 0 || statusFilter !== 'all' || categoryFilter !== 'all'

    function clearFilters() {
        setQuery('')
        setStatusFilter('all')
        setCategoryFilter('all')
    }

    return (
        <div className="space-y-6">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <div className="relative flex-1">
                    <SearchIcon className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-3 size-4 text-muted-foreground" />
                    <Input
                        aria-label="Search Devices"
                        className="pl-9"
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder="Search Devices"
                        value={query}
                    />
                </div>
                <div className="flex items-center gap-2">
                    {presentedDevices ? (
                        <span className="mr-auto text-muted-foreground text-sm tabular-nums">
                            {filteredDevices.length} of{' '}
                            {presentedDevices.length}
                        </span>
                    ) : null}
                    {hasFilters ? (
                        <Button
                            onClick={clearFilters}
                            size="sm"
                            variant="ghost"
                        >
                            Clear filters
                        </Button>
                    ) : null}
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <Button size="sm" variant="outline">
                                <ListFilterIcon data-icon="inline-start" />
                                Filter
                                {activeFilterCount > 0 ? (
                                    <Badge variant="soft">
                                        {activeFilterCount}
                                    </Badge>
                                ) : null}
                            </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-52">
                            <DropdownMenuLabel>Status</DropdownMenuLabel>
                            <DropdownMenuRadioGroup
                                onValueChange={(value) =>
                                    setStatusFilter(value as StatusFilter)
                                }
                                value={statusFilter}
                            >
                                <DropdownMenuRadioItem value="all">
                                    Any status
                                </DropdownMenuRadioItem>
                                <DropdownMenuRadioItem value="online">
                                    Online
                                </DropdownMenuRadioItem>
                                <DropdownMenuRadioItem value="offline">
                                    Offline
                                </DropdownMenuRadioItem>
                            </DropdownMenuRadioGroup>
                            <DropdownMenuSeparator />
                            <DropdownMenuLabel>Type</DropdownMenuLabel>
                            <DropdownMenuRadioGroup
                                onValueChange={(value) =>
                                    setCategoryFilter(value as CategoryFilter)
                                }
                                value={categoryFilter}
                            >
                                <DropdownMenuRadioItem value="all">
                                    Any type
                                </DropdownMenuRadioItem>
                                {categories.map((category) => (
                                    <DropdownMenuRadioItem
                                        key={category}
                                        value={category}
                                    >
                                        {getCategoryLabel(category)}
                                    </DropdownMenuRadioItem>
                                ))}
                            </DropdownMenuRadioGroup>
                        </DropdownMenuContent>
                    </DropdownMenu>
                </div>
            </div>

            {status.mode === 'offline' && presentedDevices ? (
                <Notice
                    action={<TryAgain onClick={() => void reprobe()} />}
                    description="What you see may be out of date. Nothing is saved to send later."
                    icon={ServerOffIcon}
                    title="Can’t reach the Controller"
                    tone="warning"
                />
            ) : error && presentedDevices ? (
                <Notice
                    action={<TryAgain onClick={() => void refresh()} />}
                    description="What you see may be out of date."
                    title="Couldn’t refresh the Devices"
                    tone="destructive"
                />
            ) : null}

            {renderDeviceContent({
                devices: filteredDevices,
                error,
                hasFilters,
                hasLoaded: presentedDevices !== undefined,
                isEmpty: presentedDevices?.length === 0,
                isOffline: status.mode === 'offline',
                onClearFilters: clearFilters,
                onRefresh: refresh,
                onReprobe: reprobe,
                stale,
            })}
        </div>
    )
}

function renderDeviceContent({
    devices,
    error,
    hasFilters,
    hasLoaded,
    isEmpty,
    isOffline,
    onClearFilters,
    onRefresh,
    onReprobe,
    stale,
}: {
    devices: ReturnType<typeof presentDevice>[]
    error: Error | null
    hasFilters: boolean
    hasLoaded: boolean
    isEmpty: boolean
    isOffline: boolean
    onClearFilters: () => void
    onRefresh: () => Promise<void>
    onReprobe: () => Promise<void>
    stale: boolean
}) {
    if (!hasLoaded && error && !isOffline) {
        return (
            <DeviceState
                action={<TryAgain onClick={() => void onRefresh()} />}
                description="The Controller didn’t return its Devices."
                icon={TriangleAlertIcon}
                title="Couldn’t load the Devices"
            />
        )
    }

    if (!hasLoaded && isOffline) {
        return (
            <DeviceState
                action={<TryAgain onClick={() => void onReprobe()} />}
                description="Devices appear here once it can be reached."
                icon={ServerOffIcon}
                title="Can’t reach the Controller"
            />
        )
    }

    if (!hasLoaded) {
        return <DevicesSkeleton />
    }

    if (isEmpty) {
        return (
            <DeviceState
                action={
                    <Button asChild size="sm" variant="outline">
                        <Link href="/devices/add">
                            <PlusIcon data-icon="inline-start" />
                            Add Device
                        </Link>
                    </Button>
                }
                description="Add a Device to see and control it here."
                icon={LampIcon}
                title="No Devices yet"
            />
        )
    }

    if (devices.length === 0 && hasFilters) {
        return (
            <DeviceState
                action={
                    <Button
                        onClick={onClearFilters}
                        size="sm"
                        variant="outline"
                    >
                        Clear filters
                    </Button>
                }
                description="Try a different name, status or type."
                icon={SearchXIcon}
                title="No matching Devices"
            />
        )
    }

    return <DevicesTable devices={devices} stale={stale} />
}

function DevicesTable({
    devices,
    stale,
}: {
    devices: ReturnType<typeof presentDevice>[]
    stale: boolean
}) {
    return (
        <Card className="gap-0 py-0">
            <div className="hidden grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_2rem] gap-4 border-b px-6 py-3 text-muted-foreground text-xs md:grid">
                <span>Device</span>
                <span>Model</span>
                <span>Status</span>
                <span className="sr-only">Open</span>
            </div>
            <CardContent className="divide-y p-0">
                {devices.map((device) => (
                    <div
                        className="grid gap-3 px-6 py-4 transition-colors hover:bg-muted/30 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_2rem] md:items-center md:gap-4"
                        key={device.id}
                    >
                        <div className="flex min-w-0 items-center gap-3">
                            <div className="flex size-9 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                                <DeviceIcon category={device.category} />
                            </div>
                            <div className="min-w-0">
                                <p className="truncate font-medium">
                                    {device.name}
                                </p>
                                <p className="truncate text-muted-foreground text-xs first-letter:uppercase">
                                    {device.type}
                                </p>
                            </div>
                        </div>
                        <p
                            className={`truncate text-muted-foreground text-sm ${device.model ? '' : 'hidden md:block'}`}
                        >
                            {device.model ?? '—'}
                        </p>
                        <div className="flex items-center gap-2">
                            <span
                                className={`size-1.5 shrink-0 rounded-full ${
                                    stale
                                        ? 'bg-muted-foreground'
                                        : device.online
                                          ? 'bg-primary'
                                          : 'bg-warning'
                                }`}
                            />
                            <div>
                                <p
                                    className={
                                        stale || !device.online
                                            ? 'text-muted-foreground'
                                            : undefined
                                    }
                                >
                                    {device.summary}
                                </p>
                                <p className="text-muted-foreground text-xs">
                                    {stale ? 'Last known' : device.lastSeen}
                                </p>
                            </div>
                        </div>
                        <Button asChild size="icon-sm" variant="ghost">
                            <Link
                                aria-label={`Open ${device.name}`}
                                href={`/devices/${device.id}`}
                            >
                                <ArrowUpRightIcon />
                            </Link>
                        </Button>
                    </div>
                ))}
            </CardContent>
        </Card>
    )
}

function DevicesSkeleton() {
    return (
        <Card className="gap-0 py-0">
            <CardContent className="divide-y p-0">
                {Array.from({ length: 5 }, (_, index) => (
                    <div
                        className="grid grid-cols-[auto_1fr] items-center gap-3 px-6 py-4 md:grid-cols-[auto_minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_2rem]"
                        key={index}
                    >
                        <Skeleton className="size-9" />
                        <div className="space-y-2">
                            <Skeleton className="h-4 w-28" />
                            <Skeleton className="h-3 w-20" />
                        </div>
                        <Skeleton className="hidden h-4 w-24 md:block" />
                        <Skeleton className="hidden h-4 w-32 md:block" />
                        <Skeleton className="hidden size-8 md:block" />
                    </div>
                ))}
            </CardContent>
        </Card>
    )
}

function DeviceState({
    title,
    description,
    action,
    icon: Icon,
}: {
    title: string
    description: string
    action: ReactNode
    icon: typeof LampIcon
}) {
    return (
        <Card>
            <Empty>
                <EmptyHeader>
                    <EmptyMedia variant="icon">
                        <Icon />
                    </EmptyMedia>
                    <EmptyTitle>{title}</EmptyTitle>
                    <EmptyDescription>{description}</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>{action}</EmptyContent>
            </Empty>
        </Card>
    )
}

function TryAgain({ onClick }: { onClick: () => void }) {
    return (
        <Button onClick={onClick} size="sm" variant="outline">
            <RefreshCwIcon data-icon="inline-start" />
            Try again
        </Button>
    )
}
