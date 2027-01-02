import {
    capabilitiesForDevice,
    controlsForDevice,
    deviceDetails,
    deviceNotFoundCopy,
    deviceOfflineCopy,
    failureTitle,
    noReadingsText,
    removeDeviceConfirmation,
    stateReadingsForDevice,
    useController,
} from '@nemu/controller'
import type { Device } from '@nemu/protocol'
import { useRouter, useSegments } from 'expo-router'
import { Lamp, Pencil, Trash2 } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import { Confirmation } from '~/components/confirmation'
import {
    ControlRow,
    LoadErrorBanner,
    ReadingRow,
    Readings,
    useDeviceStatus,
    useLastKnown,
} from '~/components/control-surface'
import { ControllerSheet, SheetSection } from '~/components/controller-sheet'
import {
    RoomChoice,
    SetupStatus,
    StatusLine,
    useSetupAction,
} from '~/components/device-setup'
import { useHomeControl } from '~/components/home-control'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { renameDeviceHref } from '~/lib/tab-routes'

export function DeviceSheet({
    deviceId,
    onClose,
}: {
    deviceId: string
    onClose: () => void
}) {
    const { devices, capabilities, capabilitiesCurrent, setSetupState } =
        useHomeControl()
    const lastKnown = useLastKnown()
    const statusOf = useDeviceStatus()
    const device = devices?.find((candidate) => candidate.id === deviceId)

    useEffect(() => {
        for (const subject of ['device-room', 'remove']) {
            setSetupState(`${subject}:${deviceId}`, { phase: 'idle' })
        }
    }, [deviceId, setSetupState])

    if (!device) return <MissingDeviceSheet onClose={onClose} />

    const controls = controlsForDevice(device)
    const measurements = capabilitiesForDevice(device, capabilities)
    const readings = stateReadingsForDevice(device)
    const reports =
        controls.length > 0 || measurements.length > 0 || readings.length > 0

    return (
        <ControllerSheet
            detail={statusOf(device)}
            onClose={onClose}
            title={device.name}
        >
            <LoadErrorBanner />
            {device.online || lastKnown ? null : (
                <Notice
                    {...deviceOfflineCopy(controls.length > 0)}
                    tone="warning"
                />
            )}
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
                    <Readings
                        current={device.online && !lastKnown}
                        readings={readings}
                    />
                    <Readings
                        current={capabilitiesCurrent}
                        readings={measurements}
                    />
                </SheetSection>
            ) : null}
            {reports ? null : (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {noReadingsText(device)}
                </Text>
            )}
            <SheetSection title="Details">
                {deviceDetails(device).map(({ label, value }) => (
                    <ReadingRow current key={label} label={label}>
                        {value}
                    </ReadingRow>
                ))}
            </SheetSection>
            <SheetSection title="Edit">
                <RenameDevice device={device} />
                <DeviceRoom device={device} />
                <DeviceRemoval device={device} onRemoved={onClose} />
            </SheetSection>
        </ControllerSheet>
    )
}

export function MissingDeviceSheet({ onClose }: { onClose: () => void }) {
    const { devices, live, loadFailed } = useHomeControl()
    return (
        <ControllerSheet
            missing={
                devices === undefined
                    ? 'The Device’s controls and readings'
                    : undefined
            }
            onClose={onClose}
            title="Device"
        >
            <LoadErrorBanner />
            {devices ? (
                <Empty
                    description={deviceNotFoundCopy.description}
                    icon={Lamp}
                    title={deviceNotFoundCopy.title}
                />
            ) : live && !loadFailed ? (
                <ActivityIndicator color={colors.primary} />
            ) : null}
        </ControllerSheet>
    )
}

function RenameDevice({ device }: { device: Device }) {
    const router = useRouter()
    const segments = useSegments()
    const { live } = useHomeControl()
    return (
        <View className="flex-row">
            <Button
                disabled={!live}
                icon={Pencil}
                onPress={() =>
                    router.push(renameDeviceHref(segments, device.id))
                }
                title="Rename"
                variant="outline"
            />
        </View>
    )
}

function DeviceRoom({ device }: { device: Device }) {
    const { live: reachable, rooms } = useHomeControl()
    const { assignRoom } = useController()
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
                failure={failureTitle.changeDeviceRoom}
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
    const { live: reachable, showNotice } = useHomeControl()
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
                <Confirmation
                    busy={busy}
                    copy={removeDeviceConfirmation(device)}
                    disabled={!reachable}
                    onCancel={() => setConfirming(false)}
                    onConfirm={() => void remove()}
                />
            ) : (
                <View className="flex-row">
                    <Button
                        disabled={!reachable || busy}
                        icon={Trash2}
                        onPress={() => setConfirming(true)}
                        title="Remove Device"
                        variant="destructive"
                    />
                </View>
            )}
            <SetupStatus
                failure={failureTitle.removeDevice}
                onDismiss={dismiss}
                state={state}
            />
        </View>
    )
}
