import { useController } from '@nemu/controller'
import {
    type Device,
    devicesInRoom,
    type Room,
    roomDeletionSummary,
} from '@nemu/protocol'
import { DoorOpen, TriangleAlert } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import {
    deviceIconKind,
    deviceStatus,
    RefreshButton,
    useLastKnown,
} from '~/components/control-surface'
import {
    ControllerSheet,
    SheetSection,
    useControllerSheet,
} from '~/components/controller-sheet'
import { DeviceIconTile } from '~/components/device-icon'
import {
    SetupStatus,
    SetupTextInput,
    useSetupAction,
} from '~/components/device-setup'
import { useHomeControl } from '~/components/home-control'
import { NativePicker } from '~/components/native-picker'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { roomDeletedNotice, sortRooms } from '~/lib/room-presentation'

const NO_ROOM = 'No Room'
const NO_ROOM_VALUE = ''

export function RoomSheet({
    roomId,
    onClose,
}: {
    roomId: string
    onClose: () => void
}) {
    const { rooms, roomsFailed, devices, live, status, setSetupState } =
        useHomeControl()
    const room = rooms?.find((candidate) => candidate.id === roomId)

    useEffect(() => {
        for (const subject of ['room-rename', 'room-delete']) {
            setSetupState(`${subject}:${roomId}`, { phase: 'idle' })
        }
    }, [roomId, setSetupState])

    if (!room) {
        const loading =
            rooms === undefined && !roomsFailed && status.mode !== 'offline'
        return (
            <ControllerSheet onClose={onClose} title="Room">
                {loading ? (
                    <ActivityIndicator color={colors.primary} />
                ) : rooms !== undefined ? (
                    <Empty
                        description="This Room is no longer in this Home."
                        icon={DoorOpen}
                        title="Room not found"
                    />
                ) : live ? (
                    <View accessibilityRole="alert">
                        <Empty
                            description="Connected, but the Controller did not return its Rooms."
                            icon={TriangleAlert}
                            title="Couldn’t load the Room"
                        >
                            <RefreshButton />
                        </Empty>
                    </View>
                ) : (
                    <Text className="text-muted-foreground text-sm">
                        This Room can’t be shown until the Controller is
                        reached.
                    </Text>
                )}
            </ControllerSheet>
        )
    }

    const contents = devices ? devicesInRoom(devices, room.id) : undefined

    return (
        <ControllerSheet onClose={onClose} title={room.name}>
            <SheetSection title="Devices">
                <RoomDevices contents={contents} room={room} />
            </SheetSection>
            <SheetSection title="Edit">
                <RoomRename room={room} />
                <RoomDeletion
                    contents={contents}
                    onDeleted={onClose}
                    room={room}
                />
            </SheetSection>
        </ControllerSheet>
    )
}

function RoomDevices({
    room,
    contents,
}: {
    room: Room
    contents: Device[] | undefined
}) {
    const lastKnown = useLastKnown()
    if (contents === undefined) {
        return (
            <Text className="text-muted-foreground text-sm">
                Devices haven’t been loaded from the Controller.
            </Text>
        )
    }
    if (contents.length === 0) {
        return (
            <Text className="text-muted-foreground text-sm">
                No Devices in this Room.
            </Text>
        )
    }
    return contents.map((device) => (
        <View
            className="flex-row items-center justify-between gap-3"
            key={device.id}
        >
            <DeviceIconTile
                kind={deviceIconKind(device)}
                lit={deviceStatus(device, lastKnown) === 'On'}
            />
            <View className="min-w-0 flex-1">
                <Text className="text-foreground text-sm">{device.name}</Text>
                {device.roomId === room.id ? null : (
                    <Text className="text-muted-foreground text-xs">
                        Only some of its Components are in this Room
                    </Text>
                )}
            </View>
            <Text className="text-muted-foreground text-xs">
                {deviceStatus(device, lastKnown)}
            </Text>
        </View>
    ))
}

function RoomRename({ room }: { room: Room }) {
    const { renameRoom } = useController()
    const { reachable } = useControllerSheet()
    const { state, run, dismiss, busy } = useSetupAction(
        `room-rename:${room.id}`
    )
    const [name, setName] = useState(room.name)
    const trimmed = name.trim()
    const enabled = reachable && !busy

    return (
        <View className="gap-2">
            <SetupTextInput
                editable={enabled}
                label="Room name"
                onChangeText={setName}
                value={name}
            />
            <View className="flex-row">
                <Button
                    busy={busy}
                    disabled={
                        !enabled || trimmed === '' || trimmed === room.name
                    }
                    onPress={() =>
                        run(
                            () =>
                                renameRoom({ roomId: room.id, name: trimmed }),
                            `Renamed to ${trimmed}`
                        )
                    }
                    title={busy ? 'Saving…' : 'Save name'}
                    variant="outline"
                />
            </View>
            <SetupStatus
                failure="Couldn’t rename the Room"
                onDismiss={dismiss}
                state={state}
            />
        </View>
    )
}

function RoomDeletion({
    room,
    contents,
    onDeleted,
}: {
    room: Room
    contents: Device[] | undefined
    onDeleted: () => void
}) {
    const { rooms, showNotice } = useHomeControl()
    const { deleteRoom } = useController()
    const { reachable } = useControllerSheet()
    const { state, run, dismiss, busy } = useSetupAction(
        `room-delete:${room.id}`
    )
    const [confirming, setConfirming] = useState(false)
    const [chosen, setChosen] = useState(NO_ROOM_VALUE)
    const enabled = reachable && !busy && contents !== undefined

    if (!confirming || contents === undefined) {
        return (
            <View className="flex-row">
                <Button
                    disabled={!enabled}
                    onPress={() => {
                        setChosen(NO_ROOM_VALUE)
                        setConfirming(true)
                    }}
                    title="Delete Room"
                    variant="destructive"
                />
            </View>
        )
    }

    const options = [
        { value: NO_ROOM_VALUE, label: NO_ROOM },
        ...sortRooms(rooms ?? [])
            .filter((other) => other.id !== room.id)
            .map((other) => ({ value: other.id, label: other.name })),
    ]
    const destination = options.find((option) => option.value === chosen)
    const destinationId = destination?.value || null
    const destinationName = destination?.label ?? NO_ROOM
    const count = contents.length

    async function remove() {
        const message = roomDeletedNotice(room.name, count, destinationName)
        const deleted = await run(
            () => deleteRoom(room.id, destinationId),
            message
        )
        if (deleted) {
            showNotice(message)
            onDeleted()
        }
    }

    return (
        <View className="gap-3">
            <Text className="font-medium text-base">Delete {room.name}?</Text>
            {count > 0 ? (
                <NativePicker
                    disabled={!enabled}
                    label="Move Devices to"
                    onChange={setChosen}
                    options={options}
                    selected={destinationId ?? NO_ROOM_VALUE}
                />
            ) : null}
            <Text
                accessibilityLiveRegion="polite"
                className="text-foreground text-sm leading-relaxed"
            >
                {roomDeletionSummary(count, destinationName)}
            </Text>
            <View className="flex-row flex-wrap gap-2">
                <Button
                    busy={busy}
                    disabled={!enabled}
                    onPress={remove}
                    title={busy ? 'Deleting…' : `Delete ${room.name}`}
                    variant="destructive"
                />
                <Button
                    disabled={busy}
                    onPress={() => {
                        dismiss()
                        setConfirming(false)
                    }}
                    title="Cancel"
                    variant="ghost"
                />
            </View>
            <SetupStatus
                failure="Couldn’t delete the Room"
                onDismiss={dismiss}
                state={state}
            />
        </View>
    )
}

export function CreateRoomSheet({ onClose }: { onClose: () => void }) {
    const { setSetupState } = useHomeControl()

    useEffect(() => {
        setSetupState('new-room', { phase: 'idle' })
    }, [setSetupState])

    return (
        <ControllerSheet onClose={onClose} title="New Room">
            <NewRoom onCreated={onClose} />
        </ControllerSheet>
    )
}

function NewRoom({ onCreated }: { onCreated: () => void }) {
    const { createRoom } = useController()
    const { showNotice } = useHomeControl()
    const { reachable } = useControllerSheet()
    const { state, run, dismiss, busy } = useSetupAction('new-room')
    const [name, setName] = useState('')
    const trimmed = name.trim()
    const enabled = reachable && !busy

    async function create() {
        const message = `Created ${trimmed}.`
        const created = await run(() => createRoom({ name: trimmed }), message)
        if (created) {
            showNotice(message)
            onCreated()
        }
    }

    return (
        <View className="gap-2">
            <SetupTextInput
                editable={enabled}
                label="New Room name"
                onChangeText={setName}
                placeholder="New Room"
                value={name}
            />
            <View className="flex-row">
                <Button
                    busy={busy}
                    disabled={!enabled || trimmed === ''}
                    onPress={create}
                    title={busy ? 'Creating…' : 'Create Room'}
                />
            </View>
            <SetupStatus
                failure="Couldn’t create the Room"
                onDismiss={dismiss}
                state={state}
            />
        </View>
    )
}
