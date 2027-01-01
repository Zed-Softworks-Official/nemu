import type { Device, DeviceType, Room } from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { useRouter, useSegments } from 'expo-router'
import {
    BatteryLow,
    BatteryMedium,
    ChevronRight,
    CircleCheck,
    House,
    Lamp,
    LoaderCircle,
    ServerOff,
    TriangleAlert,
    Wifi,
} from 'lucide-react-native'
import { useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, View } from 'react-native'

import { AutomationBanners } from '~/components/automation-banners'
import { useControllerSheet } from '~/components/controller-sheet'
import { type DeviceIconKind, DeviceIconTile } from '~/components/device-icon'
import { useHomeControl } from '~/components/home-control'
import { LevelSlider } from '~/components/level-slider'
import { NativeToggle } from '~/components/native-toggle'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import type { TrackedCommand } from '~/components/use-command-tracker'
import { colors } from '~/constants/colors'
import {
    capabilitiesForDevice,
    controlsForDevice,
    type DeviceControl,
    stateReadingsForDevice,
} from '~/lib/device-control'
import { sortRooms } from '~/lib/room-presentation'
import {
    addDeviceHref,
    createRoomSheetHref,
    deviceSheetHref,
    roomSheetHref,
} from '~/lib/tab-routes'

const UNASSIGNED = 'No Room'

const ICON_BY_TYPE: Record<DeviceType, DeviceIconKind> = {
    light: 'light',
    switch: 'outlet',
    strip: 'outlet',
    climate: 'climate',
    lock: 'other',
    cover: 'other',
    fan: 'other',
    contact: 'other',
    occupancy: 'other',
    sensor: 'other',
    other: 'other',
}

export function ConnectionBanner() {
    const { status, stale, reconnect } = useHomeControl()

    switch (status.mode) {
        case 'lan':
            return (
                <Notice
                    description="Connected directly on the Home network."
                    icon={House}
                    title="At home"
                />
            )
        case 'relay':
            return (
                <Notice
                    description="Connected through the encrypted Relay."
                    icon={Wifi}
                    title="Away from home"
                />
            )
        case 'probing':
            return (
                <Notice
                    description={
                        stale
                            ? 'Showing the last state this phone saw. Controls are off until it reconnects.'
                            : 'Looking for the Controller on this network, then through the Relay.'
                    }
                    icon={LoaderCircle}
                    title="Connecting…"
                />
            )
        default:
            return (
                <Notice
                    description={`${
                        stale
                            ? 'What you see is the last state this phone saw and may be out of date. '
                            : ''
                    }Controls are off. Nothing is saved to send later.`}
                    icon={ServerOff}
                    title="Can’t reach the Controller"
                    tone="warning"
                >
                    <Button
                        onPress={reconnect}
                        title="Try again"
                        variant="outline"
                    />
                </Notice>
            )
    }
}

export function LoadErrorBanner() {
    const { devices, loadError } = useHomeControl()
    if (loadError === null) return null

    if (devices === undefined) {
        return (
            <View accessibilityRole="alert">
                <Empty
                    description={`Connected, but the Controller did not return its Devices. ${loadError}`}
                    icon={TriangleAlert}
                    title="Couldn’t load the Devices"
                >
                    <RefreshButton />
                </Empty>
            </View>
        )
    }
    return (
        <Notice
            description={`What you see may be out of date. ${loadError}`}
            title="Couldn’t refresh the Devices"
            tone="destructive"
        >
            <RefreshButton />
        </Notice>
    )
}

export function RefreshButton() {
    const { refreshInventory } = useHomeControl()
    const [retrying, setRetrying] = useState(false)

    async function retry() {
        setRetrying(true)
        await refreshInventory()
        setRetrying(false)
    }

    return (
        <Button
            busy={retrying}
            disabled={retrying}
            onPress={retry}
            title={retrying ? 'Trying again…' : 'Try again'}
            variant="outline"
        />
    )
}

type Section = {
    id: string
    title: string
    devices: Device[]
    room?: Room
}

export function groupDevicesByRoom(
    devices: readonly Device[],
    rooms: readonly Room[]
): Section[] {
    const sorted = sortRooms(rooms)
    const roomIds = new Set(sorted.map((room) => room.id))
    const sections: Section[] = sorted.map((room) => ({
        id: room.id,
        title: room.name,
        room,
        devices: devices.filter((device) => device.roomId === room.id),
    }))
    const unassigned = devices.filter(
        (device) => !device.roomId || !roomIds.has(device.roomId)
    )
    if (unassigned.length > 0) {
        sections.push({
            id: 'unassigned',
            title: UNASSIGNED,
            devices: unassigned,
        })
    }
    return sections
}

export function RoomsView() {
    const router = useRouter()
    const segments = useSegments()
    const { devices, live, loadError, rooms, roomsFailed } = useHomeControl()
    if (rooms === undefined) {
        return (
            <SurfaceBody>
                {live && roomsFailed && loadError === null ? (
                    <Notice
                        description="Devices are shown without their Rooms."
                        title="Couldn’t load the Rooms"
                        tone="destructive"
                    >
                        <RefreshButton />
                    </Notice>
                ) : null}
                {(devices ?? []).map((device) => (
                    <DeviceCard device={device} key={device.id} />
                ))}
            </SurfaceBody>
        )
    }
    return (
        <SurfaceBody>
            <View className="flex-row">
                <Button
                    onPress={() => router.push(createRoomSheetHref(segments))}
                    title="New Room"
                    variant="outline"
                />
            </View>
            {groupDevicesByRoom(devices ?? [], rooms).map((section) => (
                <RoomSection key={section.id} section={section} />
            ))}
        </SurfaceBody>
    )
}

function RoomSection({ section }: { section: Section }) {
    const router = useRouter()
    const segments = useSegments()
    const { room } = section
    const title = (
        <Text
            accessibilityRole="header"
            className="min-w-0 flex-1 font-medium text-foreground text-lg"
        >
            {section.title}
        </Text>
    )
    return (
        <View
            accessibilityLabel={`Devices in ${section.title}`}
            className="gap-3"
        >
            {room ? (
                <Pressable
                    accessibilityHint="Opens the Room’s Devices and settings"
                    accessibilityLabel={room.name}
                    accessibilityRole="button"
                    className="min-h-12 flex-row items-center gap-3 rounded-sm active:bg-muted"
                    onPress={() =>
                        router.push(roomSheetHref(segments, room.id))
                    }
                >
                    {title}
                    <ChevronRight color={colors.mutedForeground} size={18} />
                </Pressable>
            ) : (
                title
            )}
            {section.devices.length === 0 ? (
                <Text className="text-muted-foreground text-sm">
                    No Devices in this Room.
                </Text>
            ) : (
                section.devices.map((device) => (
                    <DeviceCard device={device} key={device.id} />
                ))
            )}
        </View>
    )
}

export function DevicesView() {
    const { devices } = useHomeControl()
    return (
        <SurfaceBody>
            {(devices ?? []).map((device) => (
                <DeviceCard device={device} key={device.id} />
            ))}
        </SurfaceBody>
    )
}

function SurfaceBody({ children }: { children: React.ReactNode }) {
    const { devices, live, loadFailed, notice, dismissNotice, status } =
        useHomeControl()
    const router = useRouter()
    const segments = useSegments()
    return (
        <ScrollView
            contentContainerClassName="gap-6 pb-8"
            keyboardShouldPersistTaps="handled"
        >
            <ConnectionBanner />
            <AutomationBanners />
            {notice ? (
                <Notice description={notice} icon={CircleCheck}>
                    <Button
                        onPress={dismissNotice}
                        size="sm"
                        title="Dismiss"
                        variant="outline"
                    />
                </Notice>
            ) : null}
            <LoadErrorBanner />
            {devices === undefined &&
            !loadFailed &&
            status.mode !== 'offline' ? (
                <ActivityIndicator color={colors.primary} />
            ) : null}
            {live && devices?.length === 0 ? (
                <Empty
                    description="Add one to see and control it here."
                    icon={Lamp}
                    title="No Devices yet"
                >
                    <Button
                        onPress={() => router.push(addDeviceHref(segments))}
                        title="Add Device"
                    />
                </Empty>
            ) : null}
            {children}
        </ScrollView>
    )
}

export function DeviceCard({ device }: { device: Device }) {
    const { capabilities, capabilitiesCurrent, commandFor } = useHomeControl()
    const lastKnown = useLastKnown()
    const router = useRouter()
    const segments = useSegments()
    const controls = controlsForDevice(device)
    const power = controls.find(
        (control): control is ControlOf<'toggle'> =>
            control.kind === 'toggle' && control.key === 'power'
    )
    const levels = controls.filter((control) => control.kind === 'level')
    const presented = capabilitiesForDevice(device, capabilities)
    const current = device.online && !lastKnown
    const status = deviceStatus(device, lastKnown)
    const lit = status === 'On'

    return (
        <Card className={cn('p-0', lit && 'border-primary/25 bg-primary/10')}>
            <View className="flex-row items-center">
                <Pressable
                    accessibilityHint="Opens its controls and settings"
                    accessibilityLabel={device.name}
                    accessibilityRole="button"
                    accessibilityValue={{ text: status }}
                    className="min-w-0 flex-1 gap-3 rounded-sm p-4 active:bg-muted"
                    onPress={() =>
                        router.push(deviceSheetHref(segments, device.id))
                    }
                >
                    <View className="flex-row items-center gap-3">
                        <DeviceIconTile
                            kind={deviceIconKind(device)}
                            lit={lit}
                        />
                        <View className="min-w-0 flex-1 gap-1">
                            <Text
                                className={cn(
                                    'font-medium text-base',
                                    !current && 'text-muted-foreground'
                                )}
                                numberOfLines={1}
                            >
                                {device.name}
                            </Text>
                            <View className="flex-row flex-wrap items-center gap-x-2">
                                {status === 'Offline' ? (
                                    <View className="size-1.5 rounded-full bg-warning" />
                                ) : null}
                                <Text className="text-muted-foreground text-xs">
                                    {status}
                                </Text>
                                <DeviceBattery device={device} />
                            </View>
                        </View>
                    </View>
                    {levels.map((level) => (
                        <View
                            className="flex-row items-center justify-between gap-3"
                            key={level.key}
                        >
                            <Text className="min-w-0 flex-1 text-muted-foreground text-sm">
                                {level.label}
                            </Text>
                            <Text
                                className={cn(
                                    'text-sm tabular-nums',
                                    !current && 'text-muted-foreground'
                                )}
                            >
                                {level.format(level.value)}
                            </Text>
                        </View>
                    ))}
                    <CapabilityReadings
                        capabilities={presented}
                        current={capabilitiesCurrent}
                    />
                </Pressable>
                {power ? (
                    <View className="pr-4">
                        <ToggleInput control={power} device={device} />
                    </View>
                ) : null}
            </View>
            {power && commandFor(device.id, power.key) ? (
                <View className="px-4 pb-4">
                    <ControlStatus control={power} device={device} />
                </View>
            ) : null}
        </Card>
    )
}

function DeviceBattery({ device }: { device: Device }) {
    const readings = stateReadingsForDevice(device)
    const level = readings.find(({ id }) => id === 'state:battery')?.reading
    const low =
        level === '0%' ||
        readings.some(
            ({ id, reading }) => id === 'state:battery_low' && reading === 'Low'
        )
    if (!level && !low) return null
    const Icon = low ? BatteryLow : BatteryMedium
    return (
        <View className="flex-row items-center gap-1">
            <Icon
                color={low ? colors.warning : colors.mutedForeground}
                size={16}
            />
            <Text className="text-muted-foreground text-xs tabular-nums">
                {[low ? 'Low battery' : null, level]
                    .filter(Boolean)
                    .join(' · ')}
            </Text>
        </View>
    )
}

export function deviceIconKind(device: Device): DeviceIconKind {
    return ICON_BY_TYPE[device.type]
}

export function useLastKnown(): boolean {
    const { loadError, stale } = useHomeControl()
    return stale || loadError !== null
}

export function deviceStatus(device: Device, lastKnown: boolean): string {
    if (lastKnown) return 'Last known'
    if (!device.online) return 'Offline'
    const power = controlsForDevice(device).find(({ key }) => key === 'power')
    if (power?.kind !== 'toggle') return 'Online'
    return power.on ? 'On' : 'Off'
}

export function CapabilityReadings({
    capabilities,
    current,
}: {
    capabilities: ReturnType<typeof capabilitiesForDevice>
    current: boolean
}) {
    return capabilities.map((capability) => (
        <View
            className="flex-row items-center justify-between gap-3"
            key={capability.id}
        >
            <Text className="min-w-0 flex-1 text-muted-foreground text-sm">
                {capability.label}
            </Text>
            <Text
                className={cn(
                    'text-sm tabular-nums',
                    !(capability.reading && current) && 'text-muted-foreground'
                )}
            >
                {capability.reading ?? 'Unavailable'}
                {capability.reading && !current ? ' (last known)' : ''}
            </Text>
        </View>
    ))
}

export function ControlRow({
    device,
    control,
}: {
    device: Device
    control: DeviceControl
}) {
    if (control.kind === 'level') {
        return <LevelRow control={control} device={device} />
    }
    return (
        <View className="gap-2">
            <View className="flex-row items-center justify-between gap-3">
                <Text className="min-w-0 flex-1 text-foreground text-sm">
                    {control.label}
                </Text>
                <ToggleInput control={control} device={device} />
            </View>
            <ControlStatus control={control} device={device} />
        </View>
    )
}

function useControl(device: Device, control: DeviceControl) {
    const { commandFor, sendControl, dismissCommand } = useHomeControl()
    const { reachable } = useControllerSheet()
    const lastKnown = useLastKnown()
    const command = commandFor(device.id, control.key)
    const inFlight =
        command?.phase === 'sending' || command?.phase === 'pending'
    const canSend = reachable && device.online && !lastKnown
    return {
        command,
        canSend,
        inFlight,
        enabled: canSend && !inFlight,
        name: `${device.name} ${control.label}`,
        send: (desired: boolean | number) => {
            if (canSend) sendControl(device.id, control, desired)
        },
        dismiss: () => dismissCommand(device.id, control.key),
    }
}

type ControlOf<Kind extends DeviceControl['kind']> = Extract<
    DeviceControl,
    { kind: Kind }
>

function ToggleInput({
    device,
    control,
}: {
    device: Device
    control: ControlOf<'toggle'>
}) {
    const { enabled, name, send } = useControl(device, control)
    return (
        <NativeToggle
            disabled={!enabled}
            label={name}
            onValueChange={send}
            value={control.on}
        />
    )
}

function LevelRow({
    device,
    control,
}: {
    device: Device
    control: ControlOf<'level'>
}) {
    const { command, enabled, inFlight, name, send } = useControl(
        device,
        control
    )
    const lastKnown = useLastKnown()
    return (
        <View className="gap-2">
            <LevelSlider
                control={control}
                current={device.online && !lastKnown}
                enabled={enabled}
                name={name}
                onRelease={send}
                value={
                    inFlight && command
                        ? (command.desired as number)
                        : control.value
                }
            />
            <ControlStatus control={control} device={device} />
        </View>
    )
}

function ControlStatus({
    device,
    control,
}: {
    device: Device
    control: DeviceControl
}) {
    const { command, canSend, send, dismiss } = useControl(device, control)
    if (!command) return null
    return (
        <CommandStatus
            canRetry={canSend}
            command={command}
            control={control}
            onDismiss={dismiss}
            onRetry={() => send(command.desired)}
        />
    )
}

function desiredLabel(control: DeviceControl, command: TrackedCommand): string {
    if (control.kind === 'toggle') return command.desired ? 'on' : 'off'
    return control.format(command.desired as number)
}

const FINAL_TITLES = {
    rejected: 'Rejected',
    failed: 'Failed',
    unconfirmed: 'Not confirmed',
} as const

function CommandStatus({
    command,
    control,
    canRetry,
    onRetry,
    onDismiss,
}: {
    command: TrackedCommand
    control: DeviceControl
    canRetry: boolean
    onRetry: () => void
    onDismiss: () => void
}) {
    const desired = desiredLabel(control, command)
    switch (command.phase) {
        case 'sending':
            return <StatusLine>Sending {desired}…</StatusLine>
        case 'pending':
            return (
                <StatusLine>
                    Accepted. Waiting for the Device to report {desired}…
                </StatusLine>
            )
        case 'confirmed':
            return <StatusLine>Confirmed: {desired}</StatusLine>
        default:
            return (
                <Notice
                    description={command.message}
                    title={`${FINAL_TITLES[command.phase]}: ${desired}`}
                    tone={
                        command.phase === 'unconfirmed'
                            ? 'warning'
                            : 'destructive'
                    }
                >
                    <Button
                        disabled={!canRetry}
                        onPress={onRetry}
                        title="Try again"
                        variant="outline"
                    />
                    <Button
                        onPress={onDismiss}
                        title="Dismiss"
                        variant="ghost"
                    />
                </Notice>
            )
    }
}

function StatusLine({ children }: { children: React.ReactNode }) {
    return (
        <Text
            accessibilityLiveRegion="polite"
            className="text-muted-foreground text-xs"
        >
            {children}
        </Text>
    )
}
