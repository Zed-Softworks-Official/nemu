import {
    failureTitle,
    NO_ROOM,
    roomChoiceMissing,
    useController,
} from '@nemu/controller'
import type { Device, Room } from '@nemu/protocol'
import { useCallback, useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import { useControllerSheet } from '~/components/controller-sheet'
import { Field } from '~/components/field'
import { type SetupState, useHomeControl } from '~/components/home-control'
import { NativePicker } from '~/components/native-picker'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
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
        <Field
            autoCapitalize="words"
            editable={editable}
            label={label}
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
                missing={roomChoiceMissing.later}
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
                failure={failureTitle.saveDevice}
                onDismiss={dismiss}
                state={state}
            />
        </View>
    )
}

const NO_ROOM_VALUE = ''

export function RoomChoice({
    rooms,
    selected,
    enabled,
    missing = roomChoiceMissing.change,
    onChange,
}: {
    rooms: Room[] | undefined
    selected: string | null
    enabled: boolean
    missing?: string
    onChange: (roomId: string | null) => void
}) {
    const { live, refreshInventory, roomsFailed } = useHomeControl()
    if (rooms === undefined) {
        if (live) {
            return roomsFailed ? (
                <Notice
                    description={missing}
                    title={failureTitle.loadRooms}
                    tone="destructive"
                >
                    <RetryButton onRetry={refreshInventory} />
                </Notice>
            ) : (
                <ActivityIndicator color={colors.primary} />
            )
        }
        return (
            <Text className="text-muted-foreground text-sm">
                The Rooms aren’t loaded, so the Room can’t be changed right now.
            </Text>
        )
    }
    return (
        <NativePicker
            disabled={!enabled}
            label="Room"
            onChange={(value) =>
                onChange(value === NO_ROOM_VALUE ? null : value)
            }
            options={[
                ...rooms.map((room) => ({ value: room.id, label: room.name })),
                { value: NO_ROOM_VALUE, label: NO_ROOM },
            ]}
            selected={selected ?? NO_ROOM_VALUE}
        />
    )
}
