'use client'

import {
    DEVICES_NOT_RETURNED,
    type DeviceKind,
    deviceKind,
    deviceKindLabel,
    deviceStatus,
    failureTitle,
    noDevicesCopy,
    useDevices,
    useKnownCapabilities,
} from '@nemu/controller'
import type { CapabilityCurrentState, Device } from '@nemu/protocol'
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
import { Input } from '@nemu/ui/components/input'
import { Skeleton } from '@nemu/ui/components/skeleton'
import {
    ArrowUpRightIcon,
    LampIcon,
    ListFilterIcon,
    PlusIcon,
    SearchIcon,
    SearchXIcon,
} from 'lucide-react'
import Link from 'next/link'
import { useDeferredValue, useMemo, useState } from 'react'
import { TryAgain } from '~/components/states'
import { DeviceBattery, DeviceIcon } from './device-icon'
import {
    isConnected,
    LastKnownNotice,
    StateCard,
    UnreachableCard,
} from './device-states'

type StatusFilter = 'all' | 'online' | 'offline'
type CategoryFilter = 'all' | DeviceKind

const categories = Object.keys(deviceKindLabel) as DeviceKind[]

export function DevicesList() {
    const { devices, error, refresh, status } = useDevices()
    const { capabilities } = useKnownCapabilities()
    const [query, setQuery] = useState('')
    const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
    const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all')
    const deferredQuery = useDeferredValue(query)

    const filteredDevices = useMemo(() => {
        const normalizedQuery = deferredQuery.trim().toLowerCase()

        return (devices ?? []).filter((device) => {
            const matchesSearch =
                normalizedQuery.length === 0 ||
                [device.name, device.type, device.model, device.id].some(
                    (value) => value?.toLowerCase().includes(normalizedQuery)
                )
            const matchesStatus =
                statusFilter === 'all' ||
                device.online === (statusFilter === 'online')
            const matchesCategory =
                categoryFilter === 'all' ||
                deviceKind(device) === categoryFilter

            return matchesSearch && matchesStatus && matchesCategory
        })
    }, [devices, deferredQuery, statusFilter, categoryFilter])

    const stale = error !== null || !isConnected(status)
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
                    {devices ? (
                        <span className="mr-auto text-muted-foreground text-sm tabular-nums">
                            {filteredDevices.length} of {devices.length}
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
                                        {deviceKindLabel[category]}
                                    </DropdownMenuRadioItem>
                                ))}
                            </DropdownMenuRadioGroup>
                        </DropdownMenuContent>
                    </DropdownMenu>
                </div>
            </div>

            {devices ? (
                <LastKnownNotice
                    failure={error ? failureTitle.refreshDevices : null}
                    onRefresh={refresh}
                />
            ) : null}

            {renderDeviceContent({
                capabilities,
                devices: filteredDevices,
                error,
                hasFilters,
                hasLoaded: devices !== undefined,
                isEmpty: devices?.length === 0,
                isOffline: status.mode === 'offline',
                onClearFilters: clearFilters,
                onRefresh: refresh,
                stale,
            })}
        </div>
    )
}

function renderDeviceContent({
    capabilities,
    devices,
    error,
    hasFilters,
    hasLoaded,
    isEmpty,
    isOffline,
    onClearFilters,
    onRefresh,
    stale,
}: {
    capabilities: readonly CapabilityCurrentState[]
    devices: Device[]
    error: Error | null
    hasFilters: boolean
    hasLoaded: boolean
    isEmpty: boolean
    isOffline: boolean
    onClearFilters: () => void
    onRefresh: () => Promise<void>
    stale: boolean
}) {
    if (!hasLoaded && isOffline) {
        return <UnreachableCard what="Devices" />
    }

    if (!hasLoaded && error) {
        return (
            <StateCard
                description={DEVICES_NOT_RETURNED}
                failed
                title={failureTitle.loadDevices}
            >
                <TryAgain onClick={onRefresh} />
            </StateCard>
        )
    }

    if (!hasLoaded) {
        return <DevicesSkeleton />
    }

    if (isEmpty) {
        return (
            <StateCard icon={LampIcon} {...noDevicesCopy}>
                <Button asChild size="sm" variant="outline">
                    <Link href="/devices/add">
                        <PlusIcon data-icon="inline-start" />
                        Add Device
                    </Link>
                </Button>
            </StateCard>
        )
    }

    if (devices.length === 0 && hasFilters) {
        return (
            <StateCard
                description="Try a different name, status or type."
                icon={SearchXIcon}
                title="No matching Devices"
            >
                <Button onClick={onClearFilters} size="sm" variant="outline">
                    Clear filters
                </Button>
            </StateCard>
        )
    }

    return (
        <DevicesTable
            capabilities={capabilities}
            devices={devices}
            stale={stale}
        />
    )
}

function DevicesTable({
    capabilities,
    devices,
    stale,
}: {
    capabilities: readonly CapabilityCurrentState[]
    devices: Device[]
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
                        className="relative grid gap-3 px-6 py-4 transition-colors hover:bg-muted/30 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_2rem] md:items-center md:gap-4"
                        key={device.id}
                    >
                        <div className="flex min-w-0 items-center gap-3 pr-10 md:pr-0">
                            <div className="flex size-9 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                                <DeviceIcon category={deviceKind(device)} />
                            </div>
                            <div className="min-w-0">
                                <p
                                    className={
                                        stale || !device.online
                                            ? 'truncate font-medium text-muted-foreground'
                                            : 'truncate font-medium'
                                    }
                                >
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
                            <div className="min-w-0 flex-1 space-y-1">
                                <p
                                    className={
                                        stale || !device.online
                                            ? 'text-muted-foreground'
                                            : undefined
                                    }
                                >
                                    {deviceStatus(device, { capabilities })}
                                </p>
                                {stale || device.online ? (
                                    <p className="text-muted-foreground text-xs">
                                        {stale ? 'Last known' : 'Live now'}
                                    </p>
                                ) : null}
                                <DeviceBattery device={device} />
                            </div>
                        </div>
                        <Button
                            asChild
                            className="absolute top-4 right-4 md:static"
                            size="icon-sm"
                            variant="ghost"
                        >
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
