import {
    type ColorControl,
    capabilitiesForDevice,
    commandStatus,
    connectionCopy,
    DEVICES_NOT_RETURNED,
    type DeviceChange,
    type DeviceControl,
    type DeviceReading,
    deviceBattery,
    deviceKind,
    deviceStatus,
    EMPTY_ROOM,
    failureTitle,
    isInFlight,
    isLit,
    type LevelControl,
    NO_ROOM,
    noDevicesCopy,
    powerControl,
    powerInStatus,
    ROOMS_MISSING_DETAIL,
    readingText,
    STALE_CONTROLS,
    STALE_VALUES,
    type ToggleControl,
    type TrackedCommand,
} from '@nemu/controller'
import type { Device, Room } from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { useRouter, useSegments } from 'expo-router'
import {
    BatteryLow,
    BatteryMedium,
    ChevronRight,
    CircleCheck,
    House,
    Lamp,
    Plus,
    Wifi,
} from 'lucide-react-native'
import { ActivityIndicator, Pressable, ScrollView, View } from 'react-native'

import { AutomationBanners } from '~/components/automation-banners'
import { ConnectionNotice } from '~/components/connection-notice'
import { useControllerSheet } from '~/components/controller-sheet'
import { DeviceIconTile } from '~/components/device-icon'
import { StatusLine } from '~/components/device-setup'
import { useHomeControl } from '~/components/home-control'
import { ColorSlider, LevelSlider } from '~/components/level-slider'
import { NativeToggle } from '~/components/native-toggle'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { isConnected } from '~/lib/connection'
import {
    addDeviceHref,
    createRoomSheetHref,
    deviceSheetHref,
    roomSheetHref,
} from '~/lib/tab-routes'

export function ConnectionBanner({
    missing,
    readOnly,
}: {
    missing?: string
    readOnly?: boolean
}) {
    const { status } = useHomeControl()
    if (!isConnected(status)) {
        return <ConnectionNotice missing={missing} readOnly={readOnly} />
    }
    const { label, detail } = connectionCopy[status.mode]
    return (
        <Notice
            description={detail}
            icon={status.mode === 'lan' ? House : Wifi}
            title={label}
        />
    )
}

export function LoadErrorBanner({
    withRooms = false,
}: {
    withRooms?: boolean
}) {
    const { devices, live, loadError, refreshInventory, rooms, roomsFailed } =
        useHomeControl()
    const roomsToo = withRooms && live && roomsFailed
    const roomsTitle =
        rooms === undefined ? failureTitle.loadRooms : failureTitle.refreshRooms
    const roomsDetail =
        rooms === undefined ? ROOMS_MISSING_DETAIL : STALE_VALUES

    if (loadError === null) {
        return roomsToo ? (
            <Notice
                description={roomsDetail}
                title={roomsTitle}
                tone="destructive"
            >
                <RetryButton onRetry={refreshInventory} />
            </Notice>
        ) : null
    }
    if (devices === undefined) {
        return (
            <Empty
                description={sentences(
                    DEVICES_NOT_RETURNED,
                    loadError,
                    roomsToo && `${roomsTitle} either.`
                )}
                failed
                title={failureTitle.loadDevices}
            >
                <RetryButton onRetry={refreshInventory} />
            </Empty>
        )
    }
    return (
        <Notice
            description={sentences(
                STALE_CONTROLS,
                loadError,
                roomsToo &&
                    (rooms === undefined
                        ? `${roomsTitle} either. ${roomsDetail}`
                        : `${roomsTitle} either.`)
            )}
            title={failureTitle.refreshDevices}
            tone="destructive"
        >
            <RetryButton onRetry={refreshInventory} />
        </Notice>
    )
}

function sentences(...parts: (string | false)[]): string {
    return parts.filter(Boolean).join(' ')
}

type Section = {
    id: string
    title: string
    devices: Device[]
    room?: Room
}

function groupDevicesByRoom(
    devices: readonly Device[],
    rooms: readonly Room[]
): Section[] {
    const roomIds = new Set(rooms.map((room) => room.id))
    const sections: Section[] = rooms.map((room) => ({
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
            title: NO_ROOM,
            devices: unassigned,
        })
    }
    return sections
}

export function RoomsView() {
    const router = useRouter()
    const segments = useSegments()
    const { devices, live, rooms } = useHomeControl()
    if (rooms === undefined) {
        return (
            <SurfaceBody withRooms>
                {(devices ?? []).map((device) => (
                    <DeviceCard device={device} key={device.id} />
                ))}
            </SurfaceBody>
        )
    }
    return (
        <SurfaceBody withRooms>
            <View className="flex-row">
                <Button
                    disabled={!live}
                    icon={Plus}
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
                    <ChevronRight color={colors.mutedForeground} size={16} />
                </Pressable>
            ) : (
                title
            )}
            {section.devices.length === 0 ? (
                <Text className="text-muted-foreground text-sm">
                    {EMPTY_ROOM}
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

function SurfaceBody({
    withRooms,
    children,
}: {
    withRooms?: boolean
    children: React.ReactNode
}) {
    const { devices, live, loadFailed, notice, dismissNotice, status } =
        useHomeControl()
    const router = useRouter()
    const segments = useSegments()
    return (
        <ScrollView
            contentContainerClassName="gap-6 pb-8"
            keyboardShouldPersistTaps="handled"
        >
            <ConnectionBanner
                missing={devices === undefined ? 'Your Devices' : undefined}
            />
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
            <LoadErrorBanner withRooms={withRooms} />
            {devices === undefined &&
            !loadFailed &&
            status.mode !== 'offline' ? (
                <ActivityIndicator color={colors.primary} />
            ) : null}
            {live && devices?.length === 0 ? (
                <Empty
                    description={noDevicesCopy.description}
                    icon={Lamp}
                    title={noDevicesCopy.title}
                >
                    <Button
                        icon={Plus}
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
    const power = powerControl(device)
    const shown = powerInStatus(device, capabilities)?.capabilityId
    const readings = capabilitiesForDevice(device, capabilities).filter(
        ({ id }) => id !== shown
    )
    const current = device.online && !lastKnown
    const status = useDeviceStatus()(device)
    const lit = isLit(device, lastKnown)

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
                        <DeviceIconTile kind={deviceKind(device)} lit={lit} />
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
                                {device.online || lastKnown ? null : (
                                    <View className="size-1.5 rounded-full bg-warning" />
                                )}
                                <Text className="shrink text-muted-foreground text-xs tabular-nums">
                                    {status}
                                </Text>
                                <DeviceBattery device={device} />
                            </View>
                        </View>
                    </View>
                    <Readings
                        current={capabilitiesCurrent}
                        readings={readings}
                    />
                </Pressable>
                {power ? (
                    <View className="pr-4">
                        <ToggleInput control={power} device={device} />
                    </View>
                ) : null}
            </View>
            {power && commandFor(device, power) ? (
                <View className="px-4 pb-4">
                    <ControlStatus control={power} device={device} />
                </View>
            ) : null}
        </Card>
    )
}

function DeviceBattery({ device }: { device: Device }) {
    const battery = deviceBattery(device)
    if (!battery) return null
    const Icon = battery.low ? BatteryLow : BatteryMedium
    return (
        <View className="flex-row items-center gap-1">
            <Icon
                color={battery.low ? colors.warning : colors.mutedForeground}
                size={16}
            />
            <Text className="text-muted-foreground text-xs tabular-nums">
                {battery.text}
            </Text>
        </View>
    )
}

export function useLastKnown(): boolean {
    const { loadError, stale } = useHomeControl()
    return stale || loadError !== null
}

export function useDeviceStatus(): (device: Device) => string {
    const { capabilities } = useHomeControl()
    const lastKnown = useLastKnown()
    return (device) => deviceStatus(device, { capabilities, lastKnown })
}

export function Readings({
    readings,
    current,
}: {
    readings: readonly DeviceReading[]
    current: boolean
}) {
    return readings.map((reading) => (
        <ReadingRow
            current={current && reading.reading !== null}
            key={reading.id}
            label={reading.label}
        >
            {readingText(reading, current)}
        </ReadingRow>
    ))
}

export function ReadingRow({
    label,
    current,
    children,
}: {
    label: string
    current: boolean
    children: string
}) {
    return (
        <View className="flex-row items-center justify-between gap-3">
            <Text className="min-w-0 flex-1 text-muted-foreground text-sm">
                {label}
            </Text>
            <Text
                className={cn(
                    'shrink text-right text-sm tabular-nums',
                    !current && 'text-muted-foreground'
                )}
            >
                {children}
            </Text>
        </View>
    )
}

export function ControlRow({
    device,
    control,
}: {
    device: Device
    control: DeviceControl
}) {
    if (control.kind !== 'toggle') {
        return <SliderRow control={control} device={device} />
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
    const { commandFor, sendChange, dismissCommand } = useHomeControl()
    const { reachable } = useControllerSheet()
    const lastKnown = useLastKnown()
    const command = commandFor(device, control)
    const canSend = reachable && device.online && !lastKnown
    return {
        command: command?.desired.control === control.key ? command : undefined,
        canSend,
        current: device.online && !lastKnown,
        enabled: canSend && !isInFlight(command),
        name: `${device.name} ${control.label}`,
        send: (change: DeviceChange) => {
            if (canSend) sendChange(device, change)
        },
        dismiss: () => dismissCommand(device, control),
    }
}

function ToggleInput({
    device,
    control,
}: {
    device: Device
    control: ToggleControl
}) {
    const { enabled, name, send } = useControl(device, control)
    return (
        <NativeToggle
            disabled={!enabled}
            label={name}
            onValueChange={(next) => send(control.change(next))}
            value={control.on}
        />
    )
}

function SliderRow({
    device,
    control,
}: {
    device: Device
    control: LevelControl | ColorControl
}) {
    const { current, enabled, name, send } = useControl(device, control)
    const slider = { current, enabled, name }
    return (
        <View className="gap-2">
            {control.kind === 'level' ? (
                <LevelSlider
                    {...slider}
                    control={control}
                    onRelease={(value) => send(control.change(value))}
                />
            ) : (
                <ColorSlider
                    {...slider}
                    control={control}
                    onRelease={(hex) => send(control.change(hex))}
                />
            )}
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
            onDismiss={dismiss}
            onRetry={() => send(command.desired)}
        />
    )
}

function CommandStatus({
    command,
    canRetry,
    onRetry,
    onDismiss,
}: {
    command: TrackedCommand<DeviceChange>
    canRetry: boolean
    onRetry: () => void
    onDismiss: () => void
}) {
    const status = commandStatus(command, command.desired.label)
    if (status.kind === 'line') return <StatusLine>{status.text}</StatusLine>
    return (
        <Notice
            description={status.description}
            title={status.title}
            tone={status.tone}
        >
            <RetryButton disabled={!canRetry} onRetry={onRetry} />
            <Button onPress={onDismiss} title="Dismiss" variant="ghost" />
        </Notice>
    )
}
