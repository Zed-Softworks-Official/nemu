import { useController } from '@nemu/controller'
import type { Device } from '@nemu/protocol'
import { Lamp } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import {
    CapabilityReadings,
    ControlRow,
    deviceStatus,
    LoadErrorBanner,
    useLastKnown,
} from '~/components/control-surface'
import {
    ControllerSheet,
    SheetSection,
    useControllerSheet,
} from '~/components/controller-sheet'
import {
    RoomChoice,
    SetupStatus,
    SetupTextInput,
    StatusLine,
    useSetupAction,
} from '~/components/device-setup'
import { useHomeControl } from '~/components/home-control'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import {
    capabilitiesForDevice,
    controlsForDevice,
    stateReadingsForDevice,
} from '~/lib/device-control'

export function DeviceSheet({
    deviceId,
    onClose,
}: {
    deviceId: string
    onClose: () => void
}) {
    const {
        devices,
        status,
        loadFailed,
        capabilities,
        capabilitiesCurrent,
        setSetupState,
    } = useHomeControl()
    const lastKnown = useLastKnown()
    const device = devices?.find((candidate) => candidate.id === deviceId)

    useEffect(() => {
        for (const subject of ['rename', 'device-room', 'remove']) {
            setSetupState(`${subject}:${deviceId}`, { phase: 'idle' })
        }
    }, [deviceId, setSetupState])

    if (!device) {
        return (
            <ControllerSheet onClose={onClose} title="Device">
                <LoadErrorBanner />
                {loadFailed ? null : devices === undefined &&
                  status.mode !== 'offline' ? (
                    <ActivityIndicator color={colors.primary} />
                ) : devices === undefined ? (
                    <Text className="text-muted-foreground text-sm">
                        This Device can’t be shown until the Controller is
                        reached.
                    </Text>
                ) : (
                    <Empty
                        description="This Device is no longer in this Home."
                        icon={Lamp}
                        title="Device not found"
                    />
                )}
            </ControllerSheet>
        )
    }

    const controls = controlsForDevice(device)
    const measurements = capabilitiesForDevice(device, capabilities)
    const readings = stateReadingsForDevice(device)
    const reports =
        controls.length > 0 || measurements.length > 0 || readings.length > 0

    return (
        <ControllerSheet
            detail={deviceStatus(device, lastKnown)}
            onClose={onClose}
            title={device.name}
        >
            <LoadErrorBanner />
            {controls.length > 0 ? (
                <SheetSection title="Controls">
                    {controls.map((control) => (
                        <ControlRow
                            control={control}
                            device={device}
                            key={control.key}
                        />
                    ))}
                </SheetSection>
            ) : null}
            {measurements.length > 0 || readings.length > 0 ? (
                <SheetSection title="Readings">
                    <CapabilityReadings
                        capabilities={readings}
                        current={device.online && !lastKnown}
                    />
                    <CapabilityReadings
                        capabilities={measurements}
                        current={capabilitiesCurrent}
                    />
                </SheetSection>
            ) : null}
            {reports ? null : (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {hasState(device)
                        ? 'This Device reports nothing this app can show yet.'
                        : 'This Device hasn’t reported its state to the Controller yet. It appears here as soon as it does.'}
                </Text>
            )}
            <SheetSection title="Edit">
                <DeviceRename device={device} />
                <DeviceRoom device={device} />
                <DeviceRemoval device={device} onRemoved={onClose} />
            </SheetSection>
        </ControllerSheet>
    )
}

function hasState(device: Device): boolean {
    return Object.keys(device.state ?? {}).length > 0
}

function DeviceRename({ device }: { device: Device }) {
    const { renameDevice } = useController()
    const { reachable } = useControllerSheet()
    const { state, run, dismiss, busy } = useSetupAction(`rename:${device.id}`)
    const [name, setName] = useState(device.name)
    const trimmed = name.trim()
    const enabled = reachable && !busy

    return (
        <View className="gap-2">
            <SetupTextInput
                editable={enabled}
                label="Device name"
                onChangeText={setName}
                value={name}
            />
            <View className="flex-row">
                <Button
                    busy={busy}
                    disabled={
                        !enabled || trimmed === '' || trimmed === device.name
                    }
                    onPress={() =>
                        run(
                            () =>
                                renameDevice({
                                    deviceId: device.id,
                                    name: trimmed,
                                }),
                            `Renamed to ${trimmed}`
                        )
                    }
                    title={busy ? 'Saving…' : 'Save name'}
                    variant="outline"
                />
            </View>
            <SetupStatus
                failure="Couldn’t rename the Device"
                onDismiss={dismiss}
                state={state}
            />
        </View>
    )
}

function DeviceRoom({ device }: { device: Device }) {
    const { rooms } = useHomeControl()
    const { assignRoom } = useController()
    const { reachable } = useControllerSheet()
    const { state, run, dismiss, busy } = useSetupAction(
        `device-room:${device.id}`
    )
    const current = device.roomId ?? null

    function choose(roomId: string | null) {
        if (roomId === current) return
        const room = rooms?.find((candidate) => candidate.id === roomId)
        void run(
            () => assignRoom({ deviceId: device.id, roomId }),
            room ? `Moved to ${room.name}` : 'Moved out of its Room'
        )
    }

    return (
        <View className="gap-2">
            <RoomChoice
                enabled={reachable && !busy}
                onChange={choose}
                rooms={rooms}
                selected={current}
            />
            {busy ? <StatusLine>Saving…</StatusLine> : null}
            <SetupStatus
                failure="Couldn’t change the Room"
                onDismiss={dismiss}
                state={state}
            />
        </View>
    )
}

function DeviceRemoval({
    device,
    onRemoved,
}: {
    device: Device
    onRemoved: () => void
}) {
    const { removeDevice } = useController()
    const { showNotice } = useHomeControl()
    const { reachable } = useControllerSheet()
    const { state, run, dismiss, busy } = useSetupAction(`remove:${device.id}`)
    const [confirming, setConfirming] = useState(false)

    async function remove() {
        const removed = await run(
            () => removeDevice(device.id),
            `Removed ${device.name}.`
        )
        if (removed) {
            showNotice(`Removed ${device.name}.`)
            onRemoved()
        } else {
            setConfirming(false)
        }
    }

    return (
        <View className="gap-3">
            {confirming ? (
                <View className="gap-3">
                    <View className="gap-1">
                        <Text className="font-medium text-base">
                            {`Remove ${device.name} from this Home?`}
                        </Text>
                        <Text className="text-muted-foreground text-sm leading-relaxed">
                            It will need to be set up again before you can use
                            it.
                        </Text>
                    </View>
                    <View className="flex-row flex-wrap gap-2">
                        <Button
                            busy={busy}
                            disabled={!reachable || busy}
                            onPress={remove}
                            title={busy ? 'Removing…' : `Remove ${device.name}`}
                            variant="destructive"
                        />
                        <Button
                            disabled={busy}
                            onPress={() => setConfirming(false)}
                            title="Cancel"
                            variant="ghost"
                        />
                    </View>
                </View>
            ) : (
                <View className="flex-row">
                    <Button
                        disabled={!reachable || busy}
                        onPress={() => setConfirming(true)}
                        title="Remove Device"
                        variant="destructive"
                    />
                </View>
            )}
            <SetupStatus
                failure="Couldn’t remove the Device"
                onDismiss={dismiss}
                state={state}
            />
        </View>
    )
}
