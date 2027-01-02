'use client'

import {
    connectionCopy,
    EMPTY_ROOM,
    failureTitle,
    isAnyOn,
    isUnreachable,
    NO_ROOM,
    noDevicesCopy,
    ROOMS_MISSING_DETAIL,
    STALE_VALUES,
    useDevices,
    useKnownCapabilities,
} from '@nemu/controller'
import type { CapabilityCurrentState, Device, Room } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { cn } from '@nemu/ui/lib/utils'
import { ArrowUpRightIcon, LampIcon, PlusIcon } from 'lucide-react'
import Link from 'next/link'
import { type ReactNode, useMemo } from 'react'
import { TryAgain, UnreachableEmpty } from '~/components/states'
import { DeviceCard } from './device-card'
import { isConnected, LastKnownNotice, StateCard } from './device-states'
import { Page } from './page'
import { PageHeader } from './page-header'
import { StatStrip } from './stat-strip'
import { useRooms } from './use-rooms'

const SHOWN_PER_ROOM = 6
const SHOWN_WITHOUT_ROOMS = 12

type Section = {
    id: string
    name: string
    devices: Device[]
    shown: number
}

function sectionsByRoom(
    devices: Device[],
    rooms: Room[] | undefined
): Section[] {
    if (!rooms || rooms.length === 0) {
        return devices.length === 0
            ? []
            : [
                  {
                      id: 'all',
                      name: 'Devices',
                      devices,
                      shown: SHOWN_WITHOUT_ROOMS,
                  },
              ]
    }
    const roomIds = new Set(rooms.map((room) => room.id))
    const unassigned = devices.filter(
        (device) => !device.roomId || !roomIds.has(device.roomId)
    )
    return [
        ...rooms.map((room) => ({
            id: room.id,
            name: room.name,
            devices: devices.filter((device) => device.roomId === room.id),
            shown: SHOWN_PER_ROOM,
        })),
        ...(unassigned.length > 0
            ? [
                  {
                      id: 'unassigned',
                      name: NO_ROOM,
                      devices: unassigned,
                      shown: SHOWN_PER_ROOM,
                  },
              ]
            : []),
    ]
}

export function HomeDashboard() {
    const { devices, error, refresh, status } = useDevices()
    const { capabilities } = useKnownCapabilities()
    const { rooms, error: roomsError, refresh: refreshRooms } = useRooms()
    const connected = isConnected(status)

    const sections = useMemo(
        () => sectionsByRoom(devices ?? [], rooms),
        [devices, rooms]
    )

    if (!devices) {
        return (
            <HomePage>
                {isUnreachable(status) ? (
                    <UnreachableEmpty what="Devices" />
                ) : error && connected ? (
                    <StateCard
                        description={error.message}
                        failed
                        title={failureTitle.loadDevices}
                    >
                        <TryAgain onClick={refresh} />
                    </StateCard>
                ) : (
                    <>
                        <Skeleton className="h-28" />
                        <Skeleton className="h-64" />
                    </>
                )}
            </HomePage>
        )
    }

    const onlineDevices = devices.filter((device) => device.online)
    const offlineCount = devices.length - onlineDevices.length
    const activeDevices = onlineDevices.filter(isAnyOn)
    const stale = error !== null || !connected

    return (
        <HomePage
            actions={
                <Button asChild>
                    <Link href="/devices/add">
                        <PlusIcon data-icon="inline-start" />
                        Add Device
                    </Link>
                </Button>
            }
        >
            <LastKnownNotice
                failure={error ? failureTitle.refreshDevices : null}
                onRefresh={refresh}
            />

            <StatStrip
                stats={[
                    {
                        label: 'Devices online',
                        value: `${onlineDevices.length} / ${devices.length}`,
                        detail: stale
                            ? 'Last known'
                            : offlineCount === 0
                              ? 'None offline'
                              : `${offlineCount} offline`,
                        stale,
                    },
                    {
                        label: 'Currently on',
                        value: String(activeDevices.length),
                        detail: stale
                            ? 'Last known'
                            : `Out of ${onlineDevices.length} online`,
                        stale,
                    },
                    {
                        label: 'Connection',
                        value: connectionCopy[status.mode].label,
                        detail: connectionCopy[status.mode].detail,
                    },
                ]}
            />

            {roomsError && !stale ? (
                <Notice
                    action={<TryAgain onClick={refreshRooms} />}
                    description={rooms ? STALE_VALUES : ROOMS_MISSING_DETAIL}
                    title={
                        rooms
                            ? failureTitle.refreshRooms
                            : failureTitle.loadRooms
                    }
                    tone="destructive"
                />
            ) : null}

            <section className="space-y-4">
                <div className="flex items-center justify-between gap-4">
                    <div>
                        <h2 className="font-heading font-medium text-lg">
                            Your Rooms
                        </h2>
                        <p className="text-muted-foreground text-sm">
                            {stale
                                ? 'Last known Rooms and Devices.'
                                : 'Turn Devices on and off.'}
                        </p>
                    </div>
                    <div className="flex gap-2">
                        <Button asChild size="sm" variant="ghost">
                            <Link href="/rooms">Manage Rooms</Link>
                        </Button>
                        <Button asChild size="sm" variant="ghost">
                            <Link href="/devices">
                                View all
                                <ArrowUpRightIcon data-icon="inline-end" />
                            </Link>
                        </Button>
                    </div>
                </div>

                {devices.length === 0 ? (
                    <StateCard icon={LampIcon} {...noDevicesCopy}>
                        <Button asChild size="sm" variant="outline">
                            <Link href="/devices/add">
                                <PlusIcon data-icon="inline-start" />
                                Add Device
                            </Link>
                        </Button>
                    </StateCard>
                ) : null}

                {rooms === undefined && !roomsError && connected ? (
                    <Skeleton className="h-64" />
                ) : (
                    <div className="grid gap-x-4 gap-y-6 xl:grid-cols-2">
                        {sections.map((section) => (
                            <RoomSection
                                capabilities={capabilities}
                                key={section.id}
                                refreshFailed={error !== null}
                                section={section}
                                stale={stale || roomsError !== null}
                            />
                        ))}
                    </div>
                )}
            </section>
        </HomePage>
    )
}

function HomePage({
    actions,
    children,
}: {
    actions?: ReactNode
    children: ReactNode
}) {
    return (
        <Page>
            <PageHeader
                actions={actions}
                description="See what’s on and control your Devices."
                title="Home"
            />
            {children}
        </Page>
    )
}

function RoomSection({
    capabilities,
    section,
    stale,
    refreshFailed,
}: {
    capabilities: readonly CapabilityCurrentState[]
    section: Section
    stale: boolean
    refreshFailed: boolean
}) {
    const shown = section.devices.slice(0, section.shown)
    return (
        <div className="space-y-3">
            <div className="flex items-baseline gap-2">
                <h3
                    className={cn(
                        'font-heading font-medium',
                        stale && 'text-muted-foreground'
                    )}
                >
                    {section.name}
                </h3>
                <span className="text-muted-foreground text-xs tabular-nums">
                    {section.devices.length > shown.length
                        ? `${shown.length} of ${section.devices.length}`
                        : section.devices.length}
                </span>
            </div>
            {shown.length === 0 ? (
                <p className="text-muted-foreground text-sm">{EMPTY_ROOM}</p>
            ) : (
                <div className="grid gap-4 sm:grid-cols-2">
                    {shown.map((device) => (
                        <DeviceCard
                            capabilities={capabilities}
                            device={device}
                            key={device.id}
                            refreshFailed={refreshFailed}
                        />
                    ))}
                </div>
            )}
        </div>
    )
}
