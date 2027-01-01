'use client'

import { useCapabilityState, useController, useDevices } from '@nemu/controller'
import type { ConnectionStatus, Room } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { Card } from '@nemu/ui/components/card'
import {
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import {
    ArrowRightIcon,
    LampIcon,
    PlusIcon,
    RefreshCwIcon,
    ServerOffIcon,
    TriangleAlertIcon,
} from 'lucide-react'
import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'
import { presentDevice } from '~/lib/device-presentation'
import { DeviceCard } from './device-card'
import { Page } from './page'
import { PageHeader } from './page-header'
import { StatStrip } from './stat-strip'

const DESCRIPTION = 'See what’s on and control your Devices.'

const CONNECTION_DETAIL: Record<ConnectionStatus['mode'], string> = {
    lan: 'Connected directly on the Home network',
    relay: 'Connected through the encrypted Relay',
    probing: 'Looking for the Controller',
    offline: 'The Controller can’t be reached',
}

export function HomeDashboard() {
    const { devices, error, refresh, status } = useDevices()
    const { view } = useCapabilityState()
    const { getRooms, reprobe } = useController()
    const [rooms, setRooms] = useState<Room[]>([])
    const [roomsError, setRoomsError] = useState<Error | null>(null)

    useEffect(() => {
        if (status.mode !== 'lan') {
            if (status.mode === 'relay') setRooms([])
            setRoomsError(null)
            return
        }

        let cancelled = false
        void getRooms()
            .then((next) => {
                if (!cancelled) {
                    setRooms(next)
                    setRoomsError(null)
                }
            })
            .catch((nextError) => {
                if (!cancelled) {
                    setRooms([])
                    setRoomsError(
                        nextError instanceof Error
                            ? nextError
                            : new Error(String(nextError))
                    )
                }
            })

        return () => {
            cancelled = true
        }
    }, [getRooms, status.mode])

    const presentedDevices = useMemo(
        () =>
            devices?.map((device) =>
                presentDevice(device, view?.capabilities)
            ) ?? [],
        [devices, view]
    )

    const onlineDevices = presentedDevices.filter((device) => device.online)
    const offlineCount = presentedDevices.length - onlineDevices.length
    const activeDevices = presentedDevices.filter(
        (device) => device.online && device.enabled
    )

    const roomSections = useMemo(() => {
        if (rooms.length === 0) {
            return [
                {
                    id: 'all',
                    name: 'Devices',
                    devices: presentedDevices.slice(0, 12),
                    total: presentedDevices.length,
                },
            ]
        }

        const roomIds = new Set(rooms.map((room) => room.id))
        const sortedRooms = [...rooms].sort(
            (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)
        )
        const sections = sortedRooms.map((room) => {
            const inRoom = presentedDevices.filter(
                (device) => device.roomId === room.id
            )
            return {
                id: room.id,
                name: room.name,
                devices: inRoom.slice(0, 6),
                total: inRoom.length,
            }
        })
        const unassigned = presentedDevices.filter(
            (device) => !device.roomId || !roomIds.has(device.roomId)
        )
        if (unassigned.length > 0) {
            sections.push({
                id: 'unassigned',
                name: 'No Room',
                devices: unassigned.slice(0, 6),
                total: unassigned.length,
            })
        }
        return sections.filter((section) => section.devices.length > 0)
    }, [presentedDevices, rooms])

    const stale =
        error !== null || (status.mode !== 'lan' && status.mode !== 'relay')

    if (!devices && error && status.mode !== 'offline') {
        return (
            <Page>
                <PageHeader description={DESCRIPTION} title="Home" />
                <Card>
                    <Empty>
                        <EmptyHeader>
                            <EmptyMedia variant="icon">
                                <TriangleAlertIcon />
                            </EmptyMedia>
                            <EmptyTitle>Couldn’t load the Devices</EmptyTitle>
                            <EmptyDescription>{error.message}</EmptyDescription>
                        </EmptyHeader>
                        <EmptyContent>
                            <Button
                                onClick={() => void refresh()}
                                size="sm"
                                variant="outline"
                            >
                                <RefreshCwIcon data-icon="inline-start" />
                                Try again
                            </Button>
                        </EmptyContent>
                    </Empty>
                </Card>
            </Page>
        )
    }

    if (!devices && status.mode === 'offline') {
        return (
            <Page>
                <PageHeader description={DESCRIPTION} title="Home" />
                <Card>
                    <Empty>
                        <EmptyHeader>
                            <EmptyMedia variant="icon">
                                <ServerOffIcon />
                            </EmptyMedia>
                            <EmptyTitle>Can’t reach the Controller</EmptyTitle>
                            <EmptyDescription>
                                Devices appear here once it can be reached.
                            </EmptyDescription>
                        </EmptyHeader>
                        <EmptyContent>
                            <Button
                                onClick={() => void reprobe()}
                                size="sm"
                                variant="outline"
                            >
                                <RefreshCwIcon data-icon="inline-start" />
                                Try again
                            </Button>
                        </EmptyContent>
                    </Empty>
                </Card>
            </Page>
        )
    }

    if (!devices) {
        return (
            <Page>
                <PageHeader description={DESCRIPTION} title="Home" />
                <Skeleton className="h-28" />
                <Skeleton className="h-64" />
            </Page>
        )
    }

    return (
        <Page>
            <PageHeader
                actions={
                    <Button asChild>
                        <Link href="/devices/add">
                            <PlusIcon data-icon="inline-start" />
                            Add Device
                        </Link>
                    </Button>
                }
                description={DESCRIPTION}
                title="Home"
            />

            {status.mode === 'offline' ? (
                <Notice
                    action={
                        <Button
                            onClick={() => void reprobe()}
                            size="sm"
                            variant="outline"
                        >
                            <RefreshCwIcon data-icon="inline-start" />
                            Try again
                        </Button>
                    }
                    description="What you see may be out of date, and controls are off. Nothing is saved to send later."
                    icon={ServerOffIcon}
                    title="Can’t reach the Controller"
                    tone="warning"
                />
            ) : error ? (
                <Notice
                    action={
                        <Button
                            onClick={() => void refresh()}
                            size="sm"
                            variant="outline"
                        >
                            <RefreshCwIcon data-icon="inline-start" />
                            Try again
                        </Button>
                    }
                    description="What you see may be out of date, and controls are off."
                    title="Couldn’t refresh the Devices"
                    tone="destructive"
                />
            ) : null}

            <StatStrip
                stats={[
                    {
                        label: 'Devices online',
                        value: `${onlineDevices.length} / ${presentedDevices.length}`,
                        detail: stale
                            ? 'Last known'
                            : offlineCount === 0
                              ? 'None offline'
                              : `${offlineCount} offline`,
                    },
                    {
                        label: 'Currently active',
                        value: String(activeDevices.length),
                        detail: stale
                            ? 'Last known'
                            : `Out of ${onlineDevices.length} online`,
                    },
                    {
                        label: 'Connection',
                        value: status.label,
                        detail: CONNECTION_DETAIL[status.mode],
                    },
                ]}
            />

            {roomsError ? (
                <Notice
                    description="Devices are shown without their Rooms."
                    title="Couldn’t load the Rooms"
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
                            Turn Devices on and off.
                        </p>
                    </div>
                    <div className="flex gap-2">
                        <Button asChild size="sm" variant="ghost">
                            <Link href="/rooms">Manage Rooms</Link>
                        </Button>
                        <Button asChild size="sm" variant="ghost">
                            <Link href="/devices">
                                View all
                                <ArrowRightIcon data-icon="inline-end" />
                            </Link>
                        </Button>
                    </div>
                </div>

                {presentedDevices.length === 0 ? (
                    <Card>
                        <Empty>
                            <EmptyHeader>
                                <EmptyMedia variant="icon">
                                    <LampIcon />
                                </EmptyMedia>
                                <EmptyTitle>No Devices yet</EmptyTitle>
                                <EmptyDescription>
                                    Add a Device to see and control it here.
                                </EmptyDescription>
                            </EmptyHeader>
                            <EmptyContent>
                                <Button asChild size="sm" variant="outline">
                                    <Link href="/devices/add">
                                        <PlusIcon data-icon="inline-start" />
                                        Add Device
                                    </Link>
                                </Button>
                            </EmptyContent>
                        </Empty>
                    </Card>
                ) : (
                    <div className="grid gap-x-4 gap-y-6 xl:grid-cols-2">
                        {roomSections.map((room) => (
                            <div className="space-y-3" key={room.id}>
                                <div className="flex items-baseline gap-2">
                                    <h3 className="font-heading font-medium">
                                        {room.name}
                                    </h3>
                                    <span className="text-muted-foreground text-xs tabular-nums">
                                        {room.total > room.devices.length
                                            ? `${room.devices.length} of ${room.total}`
                                            : room.total}
                                    </span>
                                </div>
                                {room.devices.length === 0 ? (
                                    <p className="text-muted-foreground text-sm">
                                        No Devices in this Room yet.
                                    </p>
                                ) : (
                                    <div className="grid gap-4 sm:grid-cols-2">
                                        {room.devices.map((device) => (
                                            <DeviceCard
                                                device={device}
                                                key={device.id}
                                                refreshFailed={error !== null}
                                            />
                                        ))}
                                    </div>
                                )}
                            </div>
                        ))}
                    </div>
                )}
            </section>
        </Page>
    )
}
