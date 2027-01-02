import { failureTitle, renameCopy, useController } from '@nemu/controller'
import type { Device, Room } from '@nemu/protocol'
import { type ReactNode, useEffect, useState } from 'react'
import { View } from 'react-native'

import { ControllerSheet } from '~/components/controller-sheet'
import { SetupStatus, useSetupAction } from '~/components/device-setup'
import { MissingDeviceSheet } from '~/components/device-sheet'
import { Field } from '~/components/field'
import { useHomeControl } from '~/components/home-control'
import { MissingRoomSheet } from '~/components/room-sheet'
import { Button } from '~/components/ui/button'

export function RenameRoomSheet({
    roomId,
    onClose,
}: {
    roomId: string
    onClose: () => void
}) {
    const { rooms } = useHomeControl()
    const { renameRoom } = useController()
    const room = rooms?.find((candidate) => candidate.id === roomId)
    return (
        <RenameSheet
            copy={renameCopy.room}
            failure={failureTitle.renameRoom}
            gone={<MissingRoomSheet onClose={onClose} />}
            onClose={onClose}
            rename={(name) => renameRoom({ roomId, name })}
            renamed={room}
            stateKey={`room-rename:${roomId}`}
        />
    )
}

export function RenameDeviceSheet({
    deviceId,
    onClose,
}: {
    deviceId: string
    onClose: () => void
}) {
    const { devices } = useHomeControl()
    const { renameDevice } = useController()
    const device = devices?.find((candidate) => candidate.id === deviceId)
    return (
        <RenameSheet
            copy={renameCopy.device}
            failure={failureTitle.renameDevice}
            gone={<MissingDeviceSheet onClose={onClose} />}
            onClose={onClose}
            rename={(name) => renameDevice({ deviceId, name })}
            renamed={device}
            stateKey={`rename:${deviceId}`}
        />
    )
}

type RenameProps = {
    copy: { title: string; label: string }
    failure: string
    stateKey: string
    rename: (name: string) => Promise<unknown>
    onClose: () => void
}

function RenameSheet({
    renamed,
    gone,
    ...props
}: RenameProps & { renamed: Room | Device | undefined; gone: ReactNode }) {
    const { stateKey } = props
    const { setSetupState } = useHomeControl()

    useEffect(() => {
        setSetupState(stateKey, { phase: 'idle' })
    }, [stateKey, setSetupState])

    if (!renamed) return gone
    return (
        <ControllerSheet onClose={props.onClose} title={props.copy.title}>
            <RenameForm {...props} saved={renamed.name} />
        </ControllerSheet>
    )
}

function RenameForm({
    saved,
    copy,
    failure,
    stateKey,
    rename,
    onClose,
}: RenameProps & { saved: string }) {
    const { live } = useHomeControl()
    const { state, run, dismiss, busy } = useSetupAction(stateKey)
    const [name, setName] = useState(saved)
    const trimmed = name.trim()
    const enabled = live && !busy
    const ready = enabled && trimmed !== '' && trimmed !== saved

    async function save() {
        if (!ready) return
        if (await run(() => rename(trimmed), `Renamed to ${trimmed}`)) onClose()
    }

    return (
        <View className="gap-3">
            <Field
                autoCapitalize="words"
                autoFocus
                editable={enabled}
                label={copy.label}
                onChangeText={setName}
                onSubmitEditing={() => void save()}
                returnKeyType="done"
                value={name}
            />
            <View className="flex-row">
                <Button
                    busy={busy}
                    disabled={!ready}
                    onPress={() => void save()}
                    title={busy ? 'Saving…' : 'Save name'}
                />
            </View>
            {state.phase === 'failed' ? (
                <SetupStatus
                    failure={failure}
                    onDismiss={dismiss}
                    state={state}
                />
            ) : null}
        </View>
    )
}
