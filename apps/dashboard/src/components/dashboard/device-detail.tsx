'use client'

import {
    capabilitiesForDevice,
    connectionCopy,
    controlsForDevice,
    DEVICES_NOT_RETURNED,
    type DeviceControl,
    type DeviceReading,
    deviceDetails,
    deviceKind,
    deviceNotFoundCopy,
    deviceOfflineCopy,
    deviceStatus,
    failureTitle,
    isInFlight,
    isLit,
    NO_ROOM,
    noReadingsText,
    readingText,
    removeDeviceConfirmation,
    roomChoiceMissing,
    STALE_VALUES,
    stateReadingsForDevice,
    type ToggleControl,
    useController,
    useDevices,
    useKnownCapabilities,
} from '@nemu/controller'
import { fieldLabel } from '@nemu/controller/automation-text'
import type { Device } from '@nemu/protocol'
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
import { Badge } from '@nemu/ui/components/badge'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardAction,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from '@nemu/ui/components/dialog'
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@nemu/ui/components/dropdown-menu'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { Switch } from '@nemu/ui/components/switch'
import { cn } from '@nemu/ui/lib/utils'
import {
    ArrowLeftIcon,
    CheckIcon,
    ChevronDownIcon,
    CircleOffIcon,
    PencilIcon,
    Trash2Icon,
    XIcon,
} from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { type ReactNode, useEffect, useState } from 'react'
import { TryAgain } from '~/components/states'
import { ConnectionIcon } from '../header/connection'
import { DeviceColorInput } from './device-color-input'
import { DeviceCommandStatus } from './device-command-status'
import { DeviceControlSlider } from './device-control-slider'
import { DeviceIcon } from './device-icon'
import {
    asError,
    DisconnectedNotice,
    isConnected,
    LastKnownNotice,
    StateCard,
    UnreachableCard,
} from './device-states'
import { Page, PageColumns } from './page'
import { BackLink, PageHeader } from './page-header'
import {
    type DeviceCommands,
    useCommandConfirmation,
} from './use-command-confirmation'
import { useRooms } from './use-rooms'

const NO_ROOM_VALUE = 'no-room'

export function DeviceDetail({ deviceId }: { deviceId: string }) {
    const { devices, error, refresh, status } = useDevices()
    const { capabilities, current: capabilitiesCurrent } =
        useKnownCapabilities()
    const { patchDevice, removeDevice } = useController()
    const router = useRouter()
    const [removeOpen, setRemoveOpen] = useState(false)
    const [removing, setRemoving] = useState(false)
    const [removeError, setRemoveError] = useState<Error | null>(null)
    const [roomPatching, setRoomPatching] = useState(false)
    const [roomError, setRoomError] = useState<Error | null>(null)
    const [editingName, setEditingName] = useState(false)
    const [nameDraft, setNameDraft] = useState('')
    const [nameSaving, setNameSaving] = useState(false)
    const [nameError, setNameError] = useState<Error | null>(null)
    const { rooms, error: roomsError, refresh: refreshRooms } = useRooms()
    const device = devices?.find((candidate) => candidate.id === deviceId)
    const connected = isConnected(status)
    const stale = error !== null || !connected
    const canSend = !stale && device?.online === true
    const commands = useCommandConfirmation(device, canSend)

    useEffect(() => {
        if (!editingName && device) setNameDraft(device.name)
    }, [device, editingName])

    if (!devices && error && connected) {
        return (
            <DetailPage>
                <StateCard
                    description={DEVICES_NOT_RETURNED}
                    failed
                    title={failureTitle.loadDevice}
                >
                    <TryAgain onClick={refresh} />
                </StateCard>
            </DetailPage>
        )
    }

    if (!devices && status.mode === 'offline') {
        return (
            <DetailPage>
                <UnreachableCard what="Devices" />
            </DetailPage>
        )
    }

    if (!devices) {
        return <DeviceDetailSkeleton />
    }

    if (!device) {
        return (
            <DetailPage>
                <StateCard icon={CircleOffIcon} {...deviceNotFoundCopy}>
                    <Button asChild size="sm" variant="outline">
                        <Link href="/devices">
                            <ArrowLeftIcon data-icon="inline-start" />
                            Go to Devices
                        </Link>
                    </Button>
                </StateCard>
            </DetailPage>
        )
    }

    const controls = controlsForDevice(device)
    const power = controls.find(
        (control): control is ToggleControl =>
            control.kind === 'toggle' && control.key === 'power'
    )
    const stateReadings = stateReadingsForDevice(device)
    const measurements = capabilitiesForDevice(device, capabilities)
    const hasControls = controls.length > 0
    const hasReadings = stateReadings.length > 0 || measurements.length > 0
    const selectedRoom = rooms?.find((room) => room.id === device.roomId)
    const removal = removeDeviceConfirmation(device)
    const header = {
        device,
        lit: isLit(device, stale),
        status: deviceStatus(device, { capabilities, lastKnown: stale }),
    }

    async function handleRoomChange(nextRoomId: string | null) {
        setRoomPatching(true)
        setRoomError(null)
        try {
            await patchDevice(deviceId, { roomId: nextRoomId })
        } catch (nextError) {
            setRoomError(asError(nextError))
        }
        await Promise.all([refresh(), refreshRooms()])
        setRoomPatching(false)
    }

    async function handleNameSave() {
        const name = nameDraft.trim()
        if (!name || name === device?.name) {
            setEditingName(false)
            return
        }
        setNameSaving(true)
        setNameError(null)
        try {
            await patchDevice(deviceId, { name })
            await refresh()
            setEditingName(false)
        } catch (nextError) {
            setNameError(asError(nextError))
        } finally {
            setNameSaving(false)
        }
    }

    function startNameEdit() {
        setEditingName(true)
        setNameError(null)
    }

    async function removeCurrentDevice() {
        setRemoving(true)
        setRemoveError(null)
        try {
            await removeDevice(deviceId)
            setRemoveOpen(false)
            router.push('/devices')
        } catch (nextError) {
            setRemoveError(asError(nextError))
        } finally {
            setRemoving(false)
        }
    }

    return (
        <Page>
            <PageHeader
                back={{ href: '/devices', label: 'All Devices' }}
                description={[fieldLabel(device.type), device.model]
                    .filter(Boolean)
                    .join(' · ')}
                title={device.name}
            />

            <LastKnownNotice
                failure={error ? failureTitle.refreshDevice : null}
                onRefresh={refresh}
            />
            {!stale && !device.online ? (
                <Notice {...deviceOfflineCopy(hasControls)} tone="warning" />
            ) : null}

            <PageColumns>
                <div className="space-y-4">
                    {hasControls ? (
                        <Card>
                            <StatusHeader {...header} title="Controls">
                                {power ? (
                                    <CardAction>
                                        <ToggleSwitch
                                            canSend={canSend}
                                            commands={commands}
                                            control={power}
                                            name={device.name}
                                        />
                                    </CardAction>
                                ) : null}
                            </StatusHeader>
                            <CardContent className="space-y-5 empty:hidden">
                                {controls.map((control) => (
                                    <ControlRow
                                        canSend={canSend}
                                        commands={commands}
                                        control={control}
                                        device={device}
                                        key={control.key}
                                        onRenamed={refresh}
                                        stale={stale}
                                    />
                                ))}
                            </CardContent>
                        </Card>
                    ) : null}
                    {hasReadings || !hasControls ? (
                        <Card>
                            {hasControls ? (
                                <CardHeader>
                                    <CardTitle>Readings</CardTitle>
                                </CardHeader>
                            ) : (
                                <StatusHeader {...header} title="Readings" />
                            )}
                            <CardContent>
                                {hasReadings ? (
                                    <div className="divide-y">
                                        <Readings
                                            current={canSend}
                                            readings={stateReadings}
                                        />
                                        <Readings
                                            current={
                                                connected && capabilitiesCurrent
                                            }
                                            readings={measurements}
                                        />
                                    </div>
                                ) : (
                                    <p className="text-muted-foreground text-sm leading-relaxed">
                                        {noReadingsText(device)}
                                    </p>
                                )}
                            </CardContent>
                        </Card>
                    ) : null}
                </div>

                <div className="space-y-4">
                    <Card>
                        <CardHeader>
                            <CardTitle>Status</CardTitle>
                            <CardAction>
                                {stale ? (
                                    <Badge variant="secondary">
                                        Last known
                                    </Badge>
                                ) : device.online ? (
                                    <Badge variant="soft">Online</Badge>
                                ) : (
                                    <Badge variant="warning-soft">
                                        Offline
                                    </Badge>
                                )}
                            </CardAction>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            <div className="space-y-2">
                                <span className="text-muted-foreground text-sm">
                                    Name
                                </span>
                                <div className="flex gap-2">
                                    <span className="flex h-9 flex-1 items-center font-medium text-sm">
                                        {device.name}
                                    </span>
                                    <Dialog
                                        onOpenChange={(open) => {
                                            if (!nameSaving) {
                                                setEditingName(open)
                                                if (open) startNameEdit()
                                            }
                                        }}
                                        open={editingName}
                                    >
                                        <DialogTrigger asChild>
                                            <Button
                                                disabled={stale}
                                                size="sm"
                                                variant="outline"
                                            >
                                                <PencilIcon data-icon="inline-start" />
                                                Rename
                                            </Button>
                                        </DialogTrigger>
                                        <DialogContent>
                                            <form
                                                onSubmit={(event) => {
                                                    event.preventDefault()
                                                    void handleNameSave()
                                                }}
                                            >
                                                <DialogHeader>
                                                    <DialogTitle>
                                                        Rename Device
                                                    </DialogTitle>
                                                    <DialogDescription>
                                                        Choose a name that is
                                                        easy to recognize.
                                                    </DialogDescription>
                                                </DialogHeader>
                                                <Input
                                                    aria-label="Device name"
                                                    autoFocus
                                                    className="mt-5"
                                                    disabled={nameSaving}
                                                    onChange={(event) =>
                                                        setNameDraft(
                                                            event.target.value
                                                        )
                                                    }
                                                    value={nameDraft}
                                                />
                                                <DisconnectedNotice className="mt-3" />
                                                {nameError ? (
                                                    <Notice
                                                        className="mt-3"
                                                        description={
                                                            nameError.message
                                                        }
                                                        title={
                                                            failureTitle.renameDevice
                                                        }
                                                        tone="destructive"
                                                    />
                                                ) : null}
                                                <DialogFooter className="mt-6">
                                                    <DialogClose asChild>
                                                        <Button
                                                            disabled={
                                                                nameSaving
                                                            }
                                                            type="button"
                                                            variant="outline"
                                                        >
                                                            Cancel
                                                        </Button>
                                                    </DialogClose>
                                                    <Button
                                                        busy={nameSaving}
                                                        disabled={
                                                            !connected ||
                                                            !nameDraft.trim() ||
                                                            nameSaving
                                                        }
                                                        type="submit"
                                                    >
                                                        <CheckIcon data-icon="inline-start" />
                                                        {nameSaving
                                                            ? 'Saving…'
                                                            : 'Save name'}
                                                    </Button>
                                                </DialogFooter>
                                            </form>
                                        </DialogContent>
                                    </Dialog>
                                </div>
                            </div>
                            {deviceDetails(device).map(({ label, value }) => (
                                <MetadataRow
                                    key={label}
                                    label={label}
                                    value={value}
                                />
                            ))}
                            <div className="space-y-2">
                                <span className="text-muted-foreground text-sm">
                                    Room
                                </span>
                                <DropdownMenu>
                                    <DropdownMenuTrigger asChild>
                                        <Button
                                            busy={roomPatching}
                                            className="w-full justify-between"
                                            disabled={
                                                stale ||
                                                rooms === undefined ||
                                                roomPatching
                                            }
                                            size="sm"
                                            variant="outline"
                                        >
                                            {roomPatching
                                                ? 'Saving…'
                                                : rooms === undefined &&
                                                    !roomsError &&
                                                    connected
                                                  ? 'Loading Rooms…'
                                                  : (selectedRoom?.name ??
                                                    (device.roomId
                                                        ? 'Unknown'
                                                        : NO_ROOM))}
                                            <ChevronDownIcon />
                                        </Button>
                                    </DropdownMenuTrigger>
                                    <DropdownMenuContent
                                        align="start"
                                        className="w-(--radix-dropdown-menu-trigger-width)"
                                    >
                                        <DropdownMenuLabel>
                                            Choose a Room
                                        </DropdownMenuLabel>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuRadioGroup
                                            onValueChange={(value) =>
                                                void handleRoomChange(
                                                    value === NO_ROOM_VALUE
                                                        ? null
                                                        : value
                                                )
                                            }
                                            value={
                                                device.roomId ?? NO_ROOM_VALUE
                                            }
                                        >
                                            <DropdownMenuRadioItem
                                                value={NO_ROOM_VALUE}
                                            >
                                                {NO_ROOM}
                                            </DropdownMenuRadioItem>
                                            {(rooms ?? []).map((room) => (
                                                <DropdownMenuRadioItem
                                                    key={room.id}
                                                    value={room.id}
                                                >
                                                    {room.name}
                                                </DropdownMenuRadioItem>
                                            ))}
                                        </DropdownMenuRadioGroup>
                                    </DropdownMenuContent>
                                </DropdownMenu>
                                {roomsError && !stale ? (
                                    <Notice
                                        action={
                                            <TryAgain onClick={refreshRooms} />
                                        }
                                        className="sm:flex-col sm:items-stretch"
                                        description={
                                            rooms
                                                ? STALE_VALUES
                                                : roomChoiceMissing.change
                                        }
                                        title={
                                            rooms
                                                ? failureTitle.refreshRooms
                                                : failureTitle.loadRooms
                                        }
                                        tone="destructive"
                                    />
                                ) : null}
                                {roomError ? (
                                    <Notice
                                        description={roomError.message}
                                        title={failureTitle.changeDeviceRoom}
                                        tone="destructive"
                                    />
                                ) : null}
                            </div>
                            <MetadataRow
                                label="Device ID"
                                mono
                                value={device.id}
                            />
                        </CardContent>
                    </Card>

                    <Card>
                        <CardHeader>
                            <CardTitle>Connection</CardTitle>
                            <CardDescription>
                                How this browser reaches your Controller.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-3 text-sm">
                            <div className="flex items-start gap-2">
                                <span
                                    className={cn(
                                        'mt-0.5 shrink-0 text-muted-foreground',
                                        status.mode === 'offline' &&
                                            'text-warning'
                                    )}
                                >
                                    <ConnectionIcon mode={status.mode} />
                                </span>
                                <div>
                                    <p className="font-medium">
                                        {connectionCopy[status.mode].label}
                                    </p>
                                    <p className="text-muted-foreground">
                                        {connectionCopy[status.mode].detail}
                                    </p>
                                </div>
                            </div>
                        </CardContent>
                    </Card>

                    <Card>
                        <CardHeader>
                            <CardTitle>Remove Device</CardTitle>
                            <CardDescription>
                                Take this Device out of your Home.
                            </CardDescription>
                        </CardHeader>
                        <CardContent>
                            <AlertDialog
                                onOpenChange={(open) => {
                                    if (!removing) {
                                        setRemoveOpen(open)
                                        if (!open) setRemoveError(null)
                                    }
                                }}
                                open={removeOpen}
                            >
                                <AlertDialogTrigger asChild>
                                    <Button
                                        disabled={stale}
                                        size="sm"
                                        variant="destructive"
                                    >
                                        <Trash2Icon data-icon="inline-start" />
                                        Remove Device
                                    </Button>
                                </AlertDialogTrigger>
                                <AlertDialogContent>
                                    <AlertDialogHeader>
                                        <AlertDialogMedia>
                                            <Trash2Icon />
                                        </AlertDialogMedia>
                                        <AlertDialogTitle>
                                            {removal.title}
                                        </AlertDialogTitle>
                                        <AlertDialogDescription>
                                            {removal.body}
                                        </AlertDialogDescription>
                                    </AlertDialogHeader>
                                    <DisconnectedNotice />
                                    {removeError ? (
                                        <Notice
                                            description={removeError.message}
                                            title={failureTitle.removeDevice}
                                            tone="destructive"
                                        />
                                    ) : null}
                                    <AlertDialogFooter>
                                        <AlertDialogCancel disabled={removing}>
                                            Cancel
                                        </AlertDialogCancel>
                                        <Button
                                            busy={removing}
                                            disabled={removing || !connected}
                                            onClick={() =>
                                                void removeCurrentDevice()
                                            }
                                            variant="destructive"
                                        >
                                            <Trash2Icon data-icon="inline-start" />
                                            {removing
                                                ? removal.busy
                                                : removal.action}
                                        </Button>
                                    </AlertDialogFooter>
                                </AlertDialogContent>
                            </AlertDialog>
                        </CardContent>
                    </Card>
                </div>
            </PageColumns>
        </Page>
    )
}

function DetailPage({ children }: { children: ReactNode }) {
    return (
        <Page>
            <BackLink href="/devices" label="All Devices" />
            {children}
        </Page>
    )
}

function DeviceDetailSkeleton() {
    return (
        <DetailPage>
            <div className="space-y-3">
                <Skeleton className="h-9 w-56" />
                <Skeleton className="h-4 w-72 max-w-full" />
            </div>
            <PageColumns>
                <Skeleton className="h-80" />
                <Skeleton className="h-64" />
            </PageColumns>
        </DetailPage>
    )
}

function StatusHeader({
    device,
    lit,
    status,
    title,
    children,
}: {
    device: Device
    lit: boolean
    status: string
    title: string
    children?: ReactNode
}) {
    return (
        <CardHeader>
            <div
                className={cn(
                    'mb-3 flex size-10 items-center justify-center rounded-sm',
                    lit
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-muted text-muted-foreground'
                )}
            >
                <DeviceIcon category={deviceKind(device)} />
            </div>
            <CardTitle>{title}</CardTitle>
            <CardDescription className="tabular-nums">{status}</CardDescription>
            {children}
        </CardHeader>
    )
}

function Readings({
    current,
    readings,
}: {
    current: boolean
    readings: readonly DeviceReading[]
}) {
    return readings.map((reading) => (
        <div className="py-4 first:pt-0 last:pb-0" key={reading.id}>
            <MetadataRow
                label={reading.label}
                muted={reading.reading === null || !current}
                value={readingText(reading, current)}
            />
        </div>
    ))
}

function ToggleSwitch({
    canSend,
    commands,
    control,
    name,
}: {
    canSend: boolean
    commands: DeviceCommands
    control: ToggleControl
    name: string
}) {
    return (
        <Switch
            aria-label={`${name} ${control.label}`}
            checked={control.on}
            disabled={!canSend || isInFlight(commands.commandFor(control))}
            onCheckedChange={(next) => commands.send(control.change(next))}
        />
    )
}

function ControlRow({
    canSend,
    commands,
    control,
    device,
    onRenamed,
    stale,
}: {
    canSend: boolean
    commands: DeviceCommands
    control: DeviceControl
    device: Device
    onRenamed: () => Promise<void>
    stale: boolean
}) {
    const status = <DeviceCommandStatus commands={commands} control={control} />
    if (control.key === 'power') return status
    const disabled = !canSend || isInFlight(commands.commandFor(control))
    return (
        <div className="space-y-2">
            {control.kind === 'toggle' ? (
                <div className="flex items-center justify-between gap-3">
                    {control.outletId !== undefined &&
                    device.protocol === 'matter' ? (
                        <OutletName
                            deviceId={device.id}
                            name={control.label}
                            onRenamed={onRenamed}
                            outletId={control.outletId}
                            stale={stale}
                        />
                    ) : (
                        <span className="font-medium text-sm">
                            {control.label}
                        </span>
                    )}
                    <ToggleSwitch
                        canSend={canSend}
                        commands={commands}
                        control={control}
                        name={device.name}
                    />
                </div>
            ) : control.kind === 'level' ? (
                <DeviceControlSlider
                    control={control}
                    current={canSend}
                    disabled={disabled}
                    onRelease={(value) => commands.send(control.change(value))}
                />
            ) : (
                <DeviceColorInput
                    control={control}
                    current={canSend}
                    disabled={disabled}
                    name={device.name}
                    onPick={(hex) => commands.send(control.change(hex))}
                />
            )}
            {status}
        </div>
    )
}

function OutletName({
    deviceId,
    name,
    onRenamed,
    outletId,
    stale,
}: {
    deviceId: string
    name: string
    onRenamed: () => Promise<void>
    outletId: string
    stale: boolean
}) {
    const { patchOutlet } = useController()
    const [draft, setDraft] = useState<string | null>(null)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<Error | null>(null)

    async function save() {
        const next = draft?.trim()
        if (!next || next === name) {
            setDraft(null)
            return
        }
        setSaving(true)
        setError(null)
        try {
            await patchOutlet(deviceId, outletId, { name: next })
            await onRenamed()
            setDraft(null)
        } catch (cause) {
            setError(asError(cause))
        } finally {
            setSaving(false)
        }
    }

    if (draft === null) {
        return (
            <div className="flex min-w-0 items-center gap-1">
                <span className="font-medium text-sm">{name}</span>
                <Button
                    aria-label={`Rename ${name}`}
                    disabled={stale}
                    onClick={() => {
                        setDraft(name)
                        setError(null)
                    }}
                    size="icon-sm"
                    variant="ghost"
                >
                    <PencilIcon />
                </Button>
            </div>
        )
    }
    return (
        <div className="min-w-0 flex-1 space-y-2">
            <div className="flex items-center gap-1">
                <Input
                    aria-label="Outlet name"
                    autoFocus
                    className="h-8"
                    disabled={saving}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') void save()
                        if (event.key === 'Escape') setDraft(null)
                    }}
                    value={draft}
                />
                <Button
                    aria-label={`Save ${name} name`}
                    busy={saving}
                    disabled={saving || stale}
                    onClick={() => void save()}
                    size="icon-sm"
                    variant="ghost"
                >
                    <CheckIcon />
                </Button>
                <Button
                    aria-label="Cancel"
                    disabled={saving}
                    onClick={() => setDraft(null)}
                    size="icon-sm"
                    variant="ghost"
                >
                    <XIcon />
                </Button>
            </div>
            {error ? (
                <Notice
                    description={error.message}
                    title={failureTitle.renameOutlet}
                    tone="destructive"
                />
            ) : null}
        </div>
    )
}

function MetadataRow({
    label,
    value,
    mono = false,
    muted = false,
}: {
    label: string
    value: string
    mono?: boolean
    muted?: boolean
}) {
    return (
        <div className="flex items-start justify-between gap-4">
            <span className="shrink-0 text-muted-foreground text-sm">
                {label}
            </span>
            <span
                className={cn(
                    'min-w-0 break-all text-right font-medium text-sm tabular-nums',
                    mono && 'font-mono',
                    muted && 'text-muted-foreground'
                )}
            >
                {value}
            </span>
        </div>
    )
}
