'use client'

import {
    deleteRoomConfirmation,
    failureTitle,
    isUnreachable,
    NO_ROOM,
    renameCopy,
    useController,
    useDevices,
} from '@nemu/controller'
import { countDevices, devicesInRoom } from '@nemu/protocol'
import {
    AlertDialog,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogMedia,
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
import {
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Notice } from '@nemu/ui/components/notice'
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@nemu/ui/components/select'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { DoorOpenIcon, PencilIcon, Trash2Icon } from 'lucide-react'
import { useState } from 'react'
import { TryAgain, UnreachableEmpty } from '~/components/states'
import {
    asError,
    DisconnectedNotice,
    isConnected,
    LastKnownNotice,
    StateCard,
} from './device-states'
import { RenameDialog } from './edit-dialog'
import { NewRoomButton } from './new-room'
import { useRooms } from './use-rooms'

const NO_ROOM_VALUE = 'no-room'

export function RoomsManager() {
    const { patchRoom, deleteRoom } = useController()
    const {
        devices,
        error: devicesError,
        refresh: refreshDevices,
        status,
    } = useDevices()
    const { rooms, error: roomsError, refresh: refreshRooms } = useRooms()
    const [deletingId, setDeletingId] = useState<string | null>(null)
    const [deleteOpenId, setDeleteOpenId] = useState<string | null>(null)
    const [deleteDestination, setDeleteDestination] = useState<string | null>(
        null
    )
    const [deleteError, setDeleteError] = useState<Error | null>(null)

    const connected = isConnected(status)
    const error = roomsError ?? devicesError
    const stale = error !== null || !connected

    async function refresh() {
        await Promise.all([refreshRooms(), refreshDevices()])
    }

    async function renameRoom(roomId: string, name: string) {
        await patchRoom(roomId, { name })
        await refresh()
    }

    async function handleDelete(
        roomId: string,
        destinationRoomId: string | null
    ) {
        setDeletingId(roomId)
        setDeleteError(null)
        try {
            await deleteRoom(roomId, destinationRoomId)
            setDeleteOpenId(null)
        } catch (nextError) {
            setDeleteError(asError(nextError))
        }
        await refresh()
        setDeletingId(null)
    }

    if (!rooms || !devices) {
        if (isUnreachable(status)) return <UnreachableEmpty what="Rooms" />
        if (error && connected) {
            return (
                <StateCard
                    description={error.message}
                    failed
                    title={
                        roomsError
                            ? failureTitle.loadRooms
                            : failureTitle.loadDevices
                    }
                >
                    <TryAgain onClick={refresh} />
                </StateCard>
            )
        }
        return (
            <div className="space-y-6">
                <Skeleton className="h-40" />
                <Skeleton className="h-40" />
            </div>
        )
    }

    return (
        <div className="space-y-6">
            <LastKnownNotice
                failure={
                    roomsError
                        ? failureTitle.refreshRooms
                        : devicesError
                          ? failureTitle.refreshDevices
                          : null
                }
                onRefresh={refresh}
            />
            <Card>
                <CardHeader>
                    <CardTitle>Your Rooms</CardTitle>
                    <CardDescription>
                        Deleting a Room moves its Devices to another Room or to
                        No Room.
                    </CardDescription>
                </CardHeader>
                <CardContent className="divide-y">
                    {rooms.length === 0 ? (
                        <Empty>
                            <EmptyHeader>
                                <EmptyMedia variant="icon">
                                    <DoorOpenIcon />
                                </EmptyMedia>
                                <EmptyTitle>No Rooms yet</EmptyTitle>
                                <EmptyDescription>
                                    Create a Room, then open a Device to put it
                                    there.
                                </EmptyDescription>
                            </EmptyHeader>
                            <EmptyContent>
                                <NewRoomButton size="sm" variant="outline" />
                            </EmptyContent>
                        </Empty>
                    ) : (
                        rooms.map((room) => {
                            const isDeleting = deletingId === room.id
                            const otherRooms = rooms.filter(
                                (other) => other.id !== room.id
                            )
                            const deviceCount = devicesInRoom(
                                devices,
                                room.id
                            ).length
                            const destination = otherRooms.find(
                                (other) => other.id === deleteDestination
                            )
                            const deletion = deleteRoomConfirmation({
                                name: room.name,
                                deviceCount,
                                destination: destination?.name ?? NO_ROOM,
                            })

                            return (
                                <div
                                    className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                                    data-room-row
                                    key={room.id}
                                >
                                    <div>
                                        <p
                                            className={
                                                stale
                                                    ? 'font-medium text-muted-foreground text-sm'
                                                    : 'font-medium text-sm'
                                            }
                                        >
                                            {room.name}
                                        </p>
                                        <p className="text-muted-foreground text-xs tabular-nums">
                                            {countDevices(deviceCount)}
                                        </p>
                                    </div>

                                    <div className="flex flex-wrap gap-2">
                                        <RenameDialog
                                            copy={renameCopy.room}
                                            failed={failureTitle.renameRoom}
                                            name={room.name}
                                            onRename={(name) =>
                                                renameRoom(room.id, name)
                                            }
                                            trigger={
                                                <Button
                                                    disabled={stale}
                                                    size="sm"
                                                    variant="outline"
                                                >
                                                    <PencilIcon data-icon="inline-start" />
                                                    Rename
                                                </Button>
                                            }
                                        />
                                        <AlertDialog
                                            onOpenChange={(open) => {
                                                if (!isDeleting) {
                                                    setDeleteOpenId(
                                                        open ? room.id : null
                                                    )
                                                    setDeleteDestination(null)
                                                    setDeleteError(null)
                                                }
                                            }}
                                            open={deleteOpenId === room.id}
                                        >
                                            <AlertDialogTrigger asChild>
                                                <Button
                                                    className="text-muted-foreground hover:text-destructive"
                                                    disabled={stale}
                                                    size="sm"
                                                    variant="ghost"
                                                >
                                                    <Trash2Icon data-icon="inline-start" />
                                                    Delete
                                                </Button>
                                            </AlertDialogTrigger>
                                            <AlertDialogContent>
                                                <AlertDialogHeader>
                                                    <AlertDialogMedia>
                                                        <Trash2Icon />
                                                    </AlertDialogMedia>
                                                    <AlertDialogTitle>
                                                        {deletion.title}
                                                    </AlertDialogTitle>
                                                    <AlertDialogDescription>
                                                        {deletion.body}
                                                    </AlertDialogDescription>
                                                </AlertDialogHeader>
                                                {deviceCount > 0 ? (
                                                    <div className="flex flex-col gap-2 text-sm">
                                                        <label
                                                            className="font-medium"
                                                            htmlFor={`move-devices-${room.id}`}
                                                        >
                                                            Move Devices to
                                                        </label>
                                                        <Select
                                                            disabled={
                                                                isDeleting
                                                            }
                                                            onValueChange={(
                                                                next
                                                            ) =>
                                                                setDeleteDestination(
                                                                    next ===
                                                                        NO_ROOM_VALUE
                                                                        ? null
                                                                        : next
                                                                )
                                                            }
                                                            value={
                                                                destination?.id ??
                                                                NO_ROOM_VALUE
                                                            }
                                                        >
                                                            <SelectTrigger
                                                                className="w-full"
                                                                id={`move-devices-${room.id}`}
                                                            >
                                                                <SelectValue />
                                                            </SelectTrigger>
                                                            <SelectContent position="popper">
                                                                <SelectItem
                                                                    value={
                                                                        NO_ROOM_VALUE
                                                                    }
                                                                >
                                                                    {NO_ROOM}
                                                                </SelectItem>
                                                                {otherRooms.map(
                                                                    (other) => (
                                                                        <SelectItem
                                                                            key={
                                                                                other.id
                                                                            }
                                                                            value={
                                                                                other.id
                                                                            }
                                                                        >
                                                                            {
                                                                                other.name
                                                                            }
                                                                        </SelectItem>
                                                                    )
                                                                )}
                                                            </SelectContent>
                                                        </Select>
                                                    </div>
                                                ) : null}
                                                <DisconnectedNotice />
                                                {deleteError ? (
                                                    <Notice
                                                        description={
                                                            deleteError.message
                                                        }
                                                        title={
                                                            failureTitle.deleteRoom
                                                        }
                                                        tone="destructive"
                                                    />
                                                ) : null}
                                                <AlertDialogFooter>
                                                    <AlertDialogCancel
                                                        disabled={isDeleting}
                                                    >
                                                        Cancel
                                                    </AlertDialogCancel>
                                                    <Button
                                                        busy={isDeleting}
                                                        disabled={
                                                            isDeleting ||
                                                            !connected
                                                        }
                                                        onClick={() =>
                                                            void handleDelete(
                                                                room.id,
                                                                destination?.id ??
                                                                    null
                                                            )
                                                        }
                                                        variant="destructive"
                                                    >
                                                        <Trash2Icon data-icon="inline-start" />
                                                        {isDeleting
                                                            ? deletion.busy
                                                            : deletion.action}
                                                    </Button>
                                                </AlertDialogFooter>
                                            </AlertDialogContent>
                                        </AlertDialog>
                                    </div>
                                </div>
                            )
                        })
                    )}
                </CardContent>
            </Card>
        </div>
    )
}
