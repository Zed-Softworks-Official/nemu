'use client'

import {
    deleteRoomConfirmation,
    failureTitle,
    NO_ROOM,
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
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@nemu/ui/components/select'
import { Skeleton } from '@nemu/ui/components/skeleton'
import {
    CheckIcon,
    DoorOpenIcon,
    PencilIcon,
    PlusIcon,
    Trash2Icon,
} from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { TryAgain } from '~/components/states'
import {
    asError,
    DisconnectedNotice,
    isConnected,
    LastKnownNotice,
    StateCard,
    UnreachableCard,
} from './device-states'
import { useRooms } from './use-rooms'

const NO_ROOM_VALUE = 'no-room'

export function RoomsManager() {
    const { createRoom, patchRoom, deleteRoom } = useController()
    const {
        devices,
        error: devicesError,
        refresh: refreshDevices,
        status,
    } = useDevices()
    const { rooms, error: roomsError, refresh: refreshRooms } = useRooms()
    const [newName, setNewName] = useState('')
    const [creating, setCreating] = useState(false)
    const [createError, setCreateError] = useState<Error | null>(null)
    const [editingId, setEditingId] = useState<string | null>(null)
    const [editName, setEditName] = useState('')
    const [savingId, setSavingId] = useState<string | null>(null)
    const [deletingId, setDeletingId] = useState<string | null>(null)
    const [actionError, setActionError] = useState<Error | null>(null)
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

    async function handleCreate(event: FormEvent) {
        event.preventDefault()
        const name = newName.trim()
        if (!name) return
        setCreating(true)
        setCreateError(null)
        try {
            await createRoom({ name })
            setNewName('')
            await refresh()
        } catch (nextError) {
            setCreateError(asError(nextError))
        } finally {
            setCreating(false)
        }
    }

    async function handleRename(roomId: string) {
        const name = editName.trim()
        if (!name) return
        setSavingId(roomId)
        setActionError(null)
        try {
            await patchRoom(roomId, { name })
            setEditingId(null)
        } catch (nextError) {
            setActionError(asError(nextError))
        }
        await refresh()
        setSavingId(null)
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
        if (status.mode === 'offline') return <UnreachableCard what="Rooms" />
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
                    <CardTitle>New Room</CardTitle>
                    <CardDescription>
                        Group Devices by where they are in your Home.
                    </CardDescription>
                </CardHeader>
                <CardContent>
                    <form
                        className="flex flex-col gap-3 sm:max-w-md sm:flex-row"
                        onSubmit={(event) => void handleCreate(event)}
                    >
                        <Input
                            aria-label="Room name"
                            disabled={creating || stale}
                            onChange={(event) => setNewName(event.target.value)}
                            placeholder="Living room"
                            value={newName}
                        />
                        <Button
                            busy={creating}
                            disabled={
                                creating || stale || newName.trim().length === 0
                            }
                            type="submit"
                        >
                            <PlusIcon data-icon="inline-start" />
                            {creating ? 'Creating…' : 'Create Room'}
                        </Button>
                    </form>
                    {createError ? (
                        <Notice
                            className="mt-3"
                            description={createError.message}
                            title={failureTitle.createRoom}
                            tone="destructive"
                        />
                    ) : null}
                </CardContent>
            </Card>

            <Card>
                <CardHeader>
                    <CardTitle>Your Rooms</CardTitle>
                    <CardDescription>
                        Deleting a Room moves its Devices to another Room or to
                        No Room.
                    </CardDescription>
                </CardHeader>
                {actionError ? (
                    <CardContent>
                        <Notice
                            description={actionError.message}
                            title={failureTitle.renameRoom}
                            tone="destructive"
                        />
                    </CardContent>
                ) : null}
                <CardContent className="divide-y">
                    {rooms.length === 0 ? (
                        <Empty>
                            <EmptyHeader>
                                <EmptyMedia variant="icon">
                                    <DoorOpenIcon />
                                </EmptyMedia>
                                <EmptyTitle>No Rooms yet</EmptyTitle>
                                <EmptyDescription>
                                    Create a Room above, then open a Device to
                                    put it there.
                                </EmptyDescription>
                            </EmptyHeader>
                        </Empty>
                    ) : (
                        rooms.map((room) => {
                            const isEditing = editingId === room.id
                            const isSaving = savingId === room.id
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
                                    {isEditing ? (
                                        <Input
                                            aria-label={`Rename ${room.name}`}
                                            autoFocus
                                            className="sm:max-w-md"
                                            disabled={isSaving}
                                            onChange={(event) =>
                                                setEditName(event.target.value)
                                            }
                                            onKeyDown={(event) => {
                                                if (event.key === 'Escape') {
                                                    setEditingId(null)
                                                }
                                                if (
                                                    event.key === 'Enter' &&
                                                    !stale
                                                ) {
                                                    void handleRename(room.id)
                                                }
                                            }}
                                            value={editName}
                                        />
                                    ) : (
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
                                    )}

                                    <div className="flex flex-wrap gap-2">
                                        {isEditing ? (
                                            <>
                                                <Button
                                                    busy={isSaving}
                                                    disabled={
                                                        isSaving ||
                                                        stale ||
                                                        editName.trim()
                                                            .length === 0
                                                    }
                                                    onClick={() =>
                                                        void handleRename(
                                                            room.id
                                                        )
                                                    }
                                                    size="sm"
                                                >
                                                    <CheckIcon data-icon="inline-start" />
                                                    {isSaving
                                                        ? 'Saving…'
                                                        : 'Save name'}
                                                </Button>
                                                <Button
                                                    disabled={isSaving}
                                                    onClick={() => {
                                                        setEditingId(null)
                                                        setEditName('')
                                                    }}
                                                    size="sm"
                                                    variant="ghost"
                                                >
                                                    Cancel
                                                </Button>
                                            </>
                                        ) : (
                                            <Button
                                                disabled={stale}
                                                onClick={() => {
                                                    setEditingId(room.id)
                                                    setEditName(room.name)
                                                    setActionError(null)
                                                }}
                                                size="sm"
                                                variant="outline"
                                            >
                                                <PencilIcon data-icon="inline-start" />
                                                Rename
                                            </Button>
                                        )}

                                        {isEditing ? null : (
                                            <AlertDialog
                                                onOpenChange={(open) => {
                                                    if (!isDeleting) {
                                                        setDeleteOpenId(
                                                            open
                                                                ? room.id
                                                                : null
                                                        )
                                                        setDeleteDestination(
                                                            null
                                                        )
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
                                                                        {
                                                                            NO_ROOM
                                                                        }
                                                                    </SelectItem>
                                                                    {otherRooms.map(
                                                                        (
                                                                            other
                                                                        ) => (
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
                                                            disabled={
                                                                isDeleting
                                                            }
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
                                        )}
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
