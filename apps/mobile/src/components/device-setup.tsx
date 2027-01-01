import { useController } from '@nemu/controller'
import type { Device, Room } from '@nemu/protocol'
import { useCallback, useState } from 'react'
import { View } from 'react-native'

import { useControllerSheet } from '~/components/controller-sheet'
import { type SetupState, useHomeControl } from '~/components/home-control'
import { NativePicker } from '~/components/native-picker'
import { Button } from '~/components/ui/button'
import { Input } from '~/components/ui/input'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { errorMessage } from '~/lib/connection'

export function useSetupAction(key: string) {
    const { refreshInventory, setupState, setSetupState } = useHomeControl()
    const { reachable: live } = useControllerSheet()
    const state = setupState(key)
    const setState = useCallback(
        (next: SetupState) => setSetupState(key, next),
        [key, setSetupState]
    )

    const run = useCallback(
        async (apply: () => Promise<unknown>, done: string) => {
            if (!live) return false
            setState({ phase: 'saving' })
            try {
                await apply()
            } catch (cause) {
                setState({ phase: 'failed', message: describeRefusal(cause) })
                await refreshInventory()
                return false
            }
            await refreshInventory()
            setState({ phase: 'done', message: done })
            return true
        },
        [live, refreshInventory, setState]
    )

    const dismiss = useCallback(() => setState({ phase: 'idle' }), [setState])

    return { state, run, dismiss, busy: state.phase === 'saving', live }
}

function describeRefusal(cause: unknown): string {
    return errorMessage(cause, 'The Controller did not accept the change.')
}

export function SetupStatus({
    state,
    failure,
    onDismiss,
}: {
    state: SetupState
    failure: string
    onDismiss: () => void
}) {
    switch (state.phase) {
        case 'idle':
        case 'saving':
            return null
        case 'done':
            return <StatusLine>{state.message}</StatusLine>
        default:
            return (
                <Notice
                    description={state.message}
                    title={failure}
                    tone="destructive"
                >
                    <Button
                        onPress={onDismiss}
                        title="Dismiss"
                        variant="outline"
                    />
                </Notice>
            )
    }
}

export function StatusLine({ children }: { children: React.ReactNode }) {
    return (
        <Text
            accessibilityLiveRegion="polite"
            className="text-muted-foreground text-xs"
        >
            {children}
        </Text>
    )
}

export function SetupTextInput({
    label,
    value,
    onChangeText,
    editable,
    placeholder,
}: {
    label: string
    value: string
    onChangeText: (value: string) => void
    editable: boolean
    placeholder?: string
}) {
    return (
        <Input
            accessibilityLabel={label}
            autoCapitalize="words"
            editable={editable}
            onChangeText={onChangeText}
            placeholder={placeholder}
            value={value}
        />
    )
}

export function DeviceNameAndRoom({
    device,
    onSaved,
    saveTitle = 'Save',
}: {
    device: Device
    onSaved?: (saved: { name: string; roomId: string | null }) => void
    saveTitle?: string
}) {
    const { rooms } = useHomeControl()
    const { renameDevice, assignRoom } = useController()
    const { state, run, dismiss, busy, live } = useSetupAction(
        `device:${device.id}`
    )
    const [name, setName] = useState(device.name)
    const [roomId, setRoomId] = useState<string | null>(device.roomId ?? null)
    const enabled = live && !busy

    async function save() {
        const trimmed = name.trim()
        const saved = await run(async () => {
            if (trimmed !== device.name) {
                await renameDevice({ deviceId: device.id, name: trimmed })
            }
            if (rooms !== undefined && roomId !== (device.roomId ?? null)) {
                await assignRoom({ deviceId: device.id, roomId })
            }
        }, 'Saved')
        if (saved) onSaved?.({ name: trimmed, roomId })
    }

    return (
        <View className="gap-3">
            <SetupTextInput
                editable={enabled}
                label="Device name"
                onChangeText={setName}
                value={name}
            />
            <RoomChoice
                enabled={enabled}
                onChange={setRoomId}
                rooms={rooms}
                selected={roomId}
            />
            <View className="flex-row">
                <Button
                    busy={busy}
                    disabled={!enabled || name.trim() === ''}
                    onPress={save}
                    title={busy ? 'Saving…' : saveTitle}
                />
            </View>
            <SetupStatus
                failure="Couldn’t save the Device"
                onDismiss={dismiss}
                state={state}
            />
        </View>
    )
}

const NO_ROOM = ''

export function RoomChoice({
    rooms,
    selected,
    enabled,
    onChange,
}: {
    rooms: Room[] | undefined
    selected: string | null
    enabled: boolean
    onChange: (roomId: string | null) => void
}) {
    if (rooms === undefined) {
        return (
            <Text className="text-muted-foreground text-sm">
                Couldn’t load the Rooms, so the Room can’t be changed right now.
            </Text>
        )
    }
    return (
        <NativePicker
            disabled={!enabled}
            label="Room"
            onChange={(value) => onChange(value === NO_ROOM ? null : value)}
            options={[
                ...rooms.map((room) => ({ value: room.id, label: room.name })),
                { value: NO_ROOM, label: 'No Room' },
            ]}
            selected={selected ?? NO_ROOM}
        />
    )
}
