'use client'

import { useController } from '@nemu/controller'
import {
    countDevices,
    type Device,
    devicesInRoom,
    type Room,
    roomDeletionSummary,
} from '@nemu/protocol'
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
    DoorOpenIcon,
    LoaderCircleIcon,
    PencilIcon,
    PlusIcon,
    RefreshCwIcon,
    ServerOffIcon,
    Trash2Icon,
    TriangleAlertIcon,
} from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useState } from 'react'

const NO_ROOM = 'no-room'

export function RoomsManager() {
    const {
        status,
        reprobe,
        getRooms,
        getDevices,
        createRoom,
        patchRoom,
        deleteRoom,
    } = useController()
    const [rooms, setRooms] = useState<Room[] | undefined>(undefined)
    const [devices, setDevices] = useState<Device[]>([])
    const [error, setError] = useState<Error | null>(null)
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

    const refresh = useCallback(async () => {
        if (status.mode !== 'lan') {
            setRooms(undefined)
            return
        }
        try {
            const [nextRooms, nextDevices] = await Promise.all([
                getRooms(),
                getDevices(),
            ])
            setRooms(nextRooms)
            setDevices(nextDevices)
            setError(null)
        } catch (nextError) {
            setError(
                nextError instanceof Error
                    ? nextError
                    : new Error(String(nextError))
            )
        }
    }, [getDevices, getRooms, status.mode])

    useEffect(() => {
        void refresh()
    }, [refresh])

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
            setCreateError(
                nextError instanceof Error
                    ? nextError
                    : new Error(String(nextError))
            )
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
            await refresh()
        } catch (nextError) {
            setActionError(
                nextError instanceof Error
                    ? nextError
                    : new Error(String(nextError))
            )
        } finally {
            setSavingId(null)
        }
    }

    async function handleDelete(roomId: string) {
        setDeletingId(roomId)
        setDeleteError(null)
        try {
            await deleteRoom(roomId, deleteDestination)
            setDeleteOpenId(null)
            await refresh()
        } catch (nextError) {
            setDeleteError(
                nextError instanceof Error
                    ? nextError
                    : new Error(String(nextError))
            )
        } finally {
            setDeletingId(null)
        }
    }

    if (status.mode === 'offline' || status.mode === 'relay') {
        const offline = status.mode === 'offline'
        return (
            <Card>
                <Empty>
                    <EmptyHeader>
                        <EmptyMedia variant="icon">
                            {offline ? <ServerOffIcon /> : <DoorOpenIcon />}
                        </EmptyMedia>
                        <EmptyTitle>
                            {offline
                                ? 'Can’t reach the Controller'
                                : 'Connect to your Home network'}
                        </EmptyTitle>
                        <EmptyDescription>
                            {offline
                                ? 'Rooms appear here once it can be reached.'
                                : 'The dashboard shows and changes Rooms only on your Home network.'}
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
        )
    }

    if (!rooms && error) {
        return (
            <Card>
                <Empty>
                    <EmptyHeader>
                        <EmptyMedia variant="icon">
                            <TriangleAlertIcon />
                        </EmptyMedia>
                        <EmptyTitle>Couldn’t load the Rooms</EmptyTitle>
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
        )
    }

    if (!rooms) {
        return (
            <div className="space-y-6">
                <Skeleton className="h-40" />
                <Skeleton className="h-40" />
            </div>
        )
    }

    return (
        <div className="space-y-6">
            {error ? (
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
                    description="What you see may be out of date, and changes are off."
                    title="Couldn’t refresh the Rooms"
                    tone="destructive"
                />
            ) : null}
            <Card>
                <CardHeader>
                    <CardTitle>Create a Room</CardTitle>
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
                            aria-label="New Room name"
                            disabled={creating}
                            onChange={(event) => setNewName(event.target.value)}
                            placeholder="Living room"
                            value={newName}
                        />
                        <Button
                            disabled={
                                creating ||
                                error !== null ||
                                newName.trim().length === 0
                            }
                            type="submit"
                        >
                            {creating ? (
                                <LoaderCircleIcon
                                    className="animate-spin"
                                    data-icon="inline-start"
                                />
                            ) : (
                                <PlusIcon data-icon="inline-start" />
                            )}
                            {creating ? 'Creating…' : 'Create Room'}
                        </Button>
                    </form>
                    {createError ? (
                        <Notice
                            className="mt-3"
                            description={createError.message}
                            title="Couldn’t create the Room"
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
                            title="Couldn’t rename the Room"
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
                            const destinationName =
                                otherRooms.find(
                                    (other) => other.id === deleteDestination
                                )?.name ?? 'No Room'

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
                                            value={editName}
                                        />
                                    ) : (
                                        <div>
                                            <p className="font-medium text-sm">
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
                                                    disabled={
                                                        isSaving ||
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
                                                    {isSaving ? (
                                                        <LoaderCircleIcon
                                                            className="animate-spin"
                                                            data-icon="inline-start"
                                                        />
                                                    ) : null}
                                                    {isSaving
                                                        ? 'Saving…'
                                                        : 'Save'}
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
                                                disabled={error !== null}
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
                                                    disabled={
                                                        isEditing ||
                                                        error !== null
                                                    }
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
                                                        Delete {room.name}?
                                                    </AlertDialogTitle>
                                                    <AlertDialogDescription>
                                                        {roomDeletionSummary(
                                                            deviceCount,
                                                            destinationName
                                                        )}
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
                                                                        NO_ROOM
                                                                        ? null
                                                                        : next
                                                                )
                                                            }
                                                            value={
                                                                deleteDestination ??
                                                                NO_ROOM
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
                                                                        NO_ROOM
                                                                    }
                                                                >
                                                                    No Room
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
                                                {deleteError ? (
                                                    <Notice
                                                        description={
                                                            deleteError.message
                                                        }
                                                        title={`Couldn’t delete ${room.name}`}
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
                                                        disabled={isDeleting}
                                                        onClick={() =>
                                                            void handleDelete(
                                                                room.id
                                                            )
                                                        }
                                                        variant="destructive"
                                                    >
                                                        {isDeleting ? (
                                                            <LoaderCircleIcon
                                                                className="animate-spin"
                                                                data-icon="inline-start"
                                                            />
                                                        ) : (
                                                            <Trash2Icon data-icon="inline-start" />
                                                        )}
                                                        {isDeleting
                                                            ? 'Deleting…'
                                                            : `Delete ${room.name}`}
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
