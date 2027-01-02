import { failureTitle, newRoomCopy, useController } from '@nemu/controller'
import { useEffect, useState } from 'react'
import { View } from 'react-native'

import { ControllerScreen } from '~/components/controller-screen'
import {
    SetupStatus,
    SetupTextInput,
    useSetupAction,
} from '~/components/device-setup'
import { useHomeControl } from '~/components/home-control'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'

export function NewRoomScreen({ onClose }: { onClose: () => void }) {
    const { createRoom } = useController()
    const { live, setSetupState, showNotice } = useHomeControl()
    const { state, run, dismiss, busy } = useSetupAction('new-room')
    const [name, setName] = useState('')
    const trimmed = name.trim()
    const enabled = live && !busy

    useEffect(() => {
        setSetupState('new-room', { phase: 'idle' })
    }, [setSetupState])

    async function create() {
        const message = `Created ${trimmed}.`
        const created = await run(() => createRoom({ name: trimmed }), message)
        if (created) {
            showNotice(message)
            onClose()
        }
    }

    return (
        <ControllerScreen title={newRoomCopy.title}>
            <Text className="text-muted-foreground text-sm leading-relaxed">
                {newRoomCopy.description}
            </Text>
            <View className="gap-3">
                <SetupTextInput
                    editable={enabled}
                    label="Room name"
                    onChangeText={setName}
                    placeholder={newRoomCopy.placeholder}
                    value={name}
                />
                <View className="flex-row">
                    <Button
                        busy={busy}
                        disabled={!enabled || trimmed === ''}
                        onPress={() => void create()}
                        title={busy ? 'Creating…' : 'Create Room'}
                    />
                </View>
                <SetupStatus
                    failure={failureTitle.createRoom}
                    onDismiss={dismiss}
                    state={state}
                />
            </View>
        </ControllerScreen>
    )
}
