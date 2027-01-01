'use client'

import { useCapabilityState, useController, useDevices } from '@nemu/controller'
import {
    brightnessRange,
    colorTempRange,
    type DeviceState,
    type Room,
} from '@nemu/protocol'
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
import {
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { Separator } from '@nemu/ui/components/separator'
import { Skeleton } from '@nemu/ui/components/skeleton'
import { Switch } from '@nemu/ui/components/switch'
import { cn } from '@nemu/ui/lib/utils'
import {
    ArrowLeftIcon,
    CheckIcon,
    ChevronDownIcon,
    CircleOffIcon,
    LoaderCircleIcon,
    PencilIcon,
    RadioTowerIcon,
    RefreshCwIcon,
    ServerOffIcon,
    Trash2Icon,
    TriangleAlertIcon,
} from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import { commandControl } from '~/lib/command-confirmation'
import {
    brightnessPercentToPayload,
    colorHexPayload,
    colorTempPayload,
    normalizeHex,
    outletPayload,
    powerPayload,
} from '~/lib/device-commands'
import {
    colorTempLabel,
    formatCurrent,
    formatEnergy,
    formatPower,
    formatVoltage,
    presentDevice,
} from '~/lib/device-presentation'
import { DeviceControlSlider } from './device-control-slider'
import { DeviceBatteryIcon, DeviceIcon } from './device-icon'
import { Page, PageColumns } from './page'
import { BackLink, PageHeader } from './page-header'
import {
    UnconfirmedCommandError,
    useCommandConfirmation,
} from './use-command-confirmation'

export function DeviceDetail({ deviceId }: { deviceId: string }) {
    const { devices, error, refresh, status } = useDevices()
    const { view } = useCapabilityState()
    const {
        reprobe,
        forgetDevice,
        sendCommand,
        getRooms,
        patchDevice,
        patchOutlet,
    } = useController()
    const router = useRouter()
    const [forgetOpen, setForgetOpen] = useState(false)
    const [forgetting, setForgetting] = useState(false)
    const [forgetError, setForgetError] = useState<Error | null>(null)
    const [commandError, setCommandError] = useState<Error | null>(null)
    const [pendingPower, setPendingPower] = useState<boolean | null>(null)
    const [pendingOutlets, setPendingOutlets] = useState<
        Record<string, boolean>
    >({})
    const [rooms, setRooms] = useState<Room[]>([])
    const [roomsLoading, setRoomsLoading] = useState(false)
    const [roomsError, setRoomsError] = useState<Error | null>(null)
    const [roomPatching, setRoomPatching] = useState(false)
    const [roomError, setRoomError] = useState<Error | null>(null)
    const [editingName, setEditingName] = useState(false)
    const [nameDraft, setNameDraft] = useState('')
    const [nameSaving, setNameSaving] = useState(false)
    const [nameError, setNameError] = useState<Error | null>(null)
    const [editingOutletId, setEditingOutletId] = useState<string | null>(null)
    const [outletNameDraft, setOutletNameDraft] = useState('')
    const [outletSaving, setOutletSaving] = useState(false)
    const [outletError, setOutletError] = useState<Error | null>(null)
    const [colorDraft, setColorDraft] = useState('#FFFFFF')
    const device = devices?.find((candidate) => candidate.id === deviceId)
    const commitOnRelease = status.mode === 'relay'
    const stale =
        error !== null || status.mode === 'offline' || status.mode === 'probing'
    const controlsDisabled = stale || !device?.online

    useEffect(() => {
        if (status.mode !== 'lan') {
            if (status.mode === 'relay') setRooms([])
            setRoomsError(null)
            setRoomsLoading(false)
            return
        }

        let cancelled = false
        setRoomsLoading(true)
        void getRooms()
            .then((next) => {
                if (!cancelled) {
                    setRooms(next)
                    setRoomsError(null)
                }
            })
            .catch((nextError) => {
                if (!cancelled) {
                    setRoomsError(
                        nextError instanceof Error
                            ? nextError
                            : new Error(String(nextError))
                    )
                }
            })
            .finally(() => {
                if (!cancelled) setRoomsLoading(false)
            })

        return () => {
            cancelled = true
        }
    }, [getRooms, status.mode])

    const clearPending = (payload: DeviceState) => {
        if (commandControl(payload) === 'power') setPendingPower(null)
        if (payload.outlet !== undefined) {
            const outletId = String(payload.outlet)
            setPendingOutlets(({ [outletId]: _, ...rest }) => rest)
        }
    }
    const track = useCommandConfirmation(device, {
        onConfirmed: (payload, errorsLeft) => {
            clearPending(payload)
            if (!errorsLeft) setCommandError(null)
        },
        onFailure: (nextError, payload) => {
            clearPending(payload)
            setCommandError(nextError)
        },
    })

    useEffect(() => {
        setPendingPower(null)
        setPendingOutlets({})
        setCommandError(null)
    }, [deviceId])

    useEffect(() => {
        if (!device) return
        const presented = presentDevice(device, view?.capabilities)
        if (presented.colorHex) {
            setColorDraft(presented.colorHex)
        }
    }, [device, view])

    useEffect(() => {
        if (!editingName && device) setNameDraft(device.name)
    }, [device, editingName])

    if (!devices && error && status.mode !== 'offline') {
        return (
            <DetailState
                action="Try again"
                description="The Controller didn’t return its Devices."
                icon={TriangleAlertIcon}
                onAction={() => void refresh()}
                title="Couldn’t load the Device"
            />
        )
    }

    if (!devices && status.mode === 'offline') {
        return (
            <DetailState
                action="Try again"
                description="The Device appears here once it can be reached."
                icon={ServerOffIcon}
                onAction={() => void reprobe()}
                title="Can’t reach the Controller"
            />
        )
    }

    if (!devices) {
        return <DeviceDetailSkeleton />
    }

    if (!device) {
        return (
            <DetailState
                action="Go to Devices"
                description="It may have been removed from this Home."
                href="/devices"
                icon={CircleOffIcon}
                title="Device not found"
            />
        )
    }

    const presented = presentDevice(device, view?.capabilities)
    const stateEntries = Object.entries(device.state ?? {})
        .filter(([key]) => key !== 'outlets')
        .slice(0, 6)
    const powerChecked = pendingPower ?? presented.enabled
    const selectedRoom = rooms.find((room) => room.id === presented.roomId)
    const isMatter = device.protocol === 'matter'
    const protocolLabel = isMatter ? 'Matter' : 'Zigbee'
    const stripOutlets = presented.outlets
    const lit =
        !controlsDisabled && presented.supportsPower && presented.enabled
    const roomLabel =
        selectedRoom?.name ??
        (presented.roomId && (status.mode !== 'lan' || roomsError)
            ? 'Unknown'
            : 'No Room')

    async function runCommand(payload: DeviceState) {
        setCommandError(null)
        const command = track(payload)
        try {
            const result = await sendCommand({ deviceId, payload })
            if (!result.ok) {
                throw new Error(
                    result.error?.message ??
                        'The Controller couldn’t carry out the Command.'
                )
            }
            command.accepted(result)
        } catch (nextError) {
            command.failed(
                nextError instanceof Error
                    ? nextError
                    : new Error(String(nextError))
            )
        }
    }

    async function handlePowerChange(next: boolean) {
        setPendingPower(next)
        await runCommand(powerPayload(next))
    }

    async function handleOutletChange(outletId: string, next: boolean) {
        setPendingOutlets((current) => ({ ...current, [outletId]: next }))
        await runCommand(outletPayload(outletId, next))
    }

    async function handleRoomChange(nextRoomId: string | null) {
        setRoomPatching(true)
        setRoomError(null)
        try {
            await patchDevice(deviceId, { roomId: nextRoomId })
            await refresh()
        } catch (nextError) {
            setRoomError(
                nextError instanceof Error
                    ? nextError
                    : new Error(String(nextError))
            )
        } finally {
            setRoomPatching(false)
        }
    }

    async function handleNameSave() {
        const name = nameDraft.trim()
        if (!name || name === presented.name) {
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
            setNameError(
                nextError instanceof Error
                    ? nextError
                    : new Error(String(nextError))
            )
        } finally {
            setNameSaving(false)
        }
    }

    function startNameEdit() {
        setEditingName(true)
        setNameDraft(presented.name)
        setNameError(null)
    }

    async function handleOutletNameSave(outletId: string, currentName: string) {
        const name = outletNameDraft.trim()
        if (!name || name === currentName) {
            setEditingOutletId(null)
            return
        }
        setOutletSaving(true)
        setOutletError(null)
        try {
            await patchOutlet(deviceId, outletId, { name })
            await refresh()
            setEditingOutletId(null)
        } catch (nextError) {
            setOutletError(
                nextError instanceof Error
                    ? nextError
                    : new Error(String(nextError))
            )
        } finally {
            setOutletSaving(false)
        }
    }

    async function forgetCurrentDevice() {
        setForgetting(true)
        setForgetError(null)
        try {
            await forgetDevice(deviceId)
            setForgetOpen(false)
            router.push('/devices')
        } catch (nextError) {
            setForgetError(
                nextError instanceof Error
                    ? nextError
                    : new Error(String(nextError))
            )
        } finally {
            setForgetting(false)
        }
    }

    return (
        <Page>
            <PageHeader
                back={{ href: '/devices', label: 'All Devices' }}
                description={`${formatStateKey(presented.type)} · ${presented.model ?? 'Unknown model'}`}
                title={presented.name}
            />

            {status.mode === 'offline' ? (
                <Notice
                    action={
                        <Button
                            onClick={() => void reprobe()}
                            size="sm"
                            variant="outline"
                        >
                            <RefreshCwIcon data-icon="inline-start" />
                            Try again
                        </Button>
                    }
                    description="What you see may be out of date, and controls are off. Nothing is saved to send later."
                    icon={ServerOffIcon}
                    title="Can’t reach the Controller"
                    tone="warning"
                />
            ) : error ? (
                <Notice
                    action={
                        <Button
                            onClick={() => void refresh()}
                            size="sm"
                            variant="outline"
                        >
                            <RefreshCwIcon data-icon="inline-start" />
                            Try again
                        </Button>
                    }
                    description="What you see may be out of date, and controls are off."
                    title="Couldn’t refresh the Device"
                    tone="destructive"
                />
            ) : null}

            <PageColumns>
                <div className="space-y-4">
                    <Card>
                        <CardHeader>
                            <div
                                className={`mb-3 flex size-10 items-center justify-center rounded-sm ${
                                    lit
                                        ? 'bg-primary text-primary-foreground'
                                        : 'bg-muted text-muted-foreground'
                                }`}
                            >
                                <DeviceIcon category={presented.category} />
                            </div>
                            <CardTitle>Controls</CardTitle>
                            <CardDescription>
                                {stale
                                    ? `Last known · ${presented.summary}`
                                    : presented.summary}
                            </CardDescription>
                            {presented.supportsPower ? (
                                <CardAction className="flex items-center gap-3">
                                    <Switch
                                        aria-label={`${presented.name} power`}
                                        checked={powerChecked}
                                        disabled={controlsDisabled}
                                        onCheckedChange={(next) =>
                                            void handlePowerChange(next)
                                        }
                                    />
                                </CardAction>
                            ) : null}
                        </CardHeader>
                        <CardContent className="space-y-5">
                            {presented.power !== undefined ||
                            presented.energy !== undefined ||
                            presented.voltage !== undefined ||
                            presented.current !== undefined ? (
                                <div
                                    className={`flex flex-wrap gap-x-6 gap-y-1 text-sm tabular-nums ${
                                        controlsDisabled
                                            ? 'text-muted-foreground'
                                            : ''
                                    }`}
                                >
                                    {presented.power !== undefined ? (
                                        <div>
                                            <p className="text-muted-foreground text-xs">
                                                Power
                                            </p>
                                            <p className="font-medium">
                                                {formatPower(presented.power)}
                                            </p>
                                        </div>
                                    ) : null}
                                    {presented.energy !== undefined ? (
                                        <div>
                                            <p className="text-muted-foreground text-xs">
                                                Energy
                                            </p>
                                            <p className="font-medium">
                                                {formatEnergy(presented.energy)}
                                            </p>
                                        </div>
                                    ) : null}
                                    {presented.voltage !== undefined ? (
                                        <div>
                                            <p className="text-muted-foreground text-xs">
                                                Voltage
                                            </p>
                                            <p className="font-medium">
                                                {formatVoltage(
                                                    presented.voltage
                                                )}
                                            </p>
                                        </div>
                                    ) : null}
                                    {presented.current !== undefined ? (
                                        <div>
                                            <p className="text-muted-foreground text-xs">
                                                Current
                                            </p>
                                            <p className="font-medium">
                                                {formatCurrent(
                                                    presented.current
                                                )}
                                            </p>
                                        </div>
                                    ) : null}
                                </div>
                            ) : null}

                            {stripOutlets && stripOutlets.length > 0 ? (
                                <div className="space-y-1">
                                    {stripOutlets.map((outlet) => {
                                        const checked =
                                            pendingOutlets[outlet.id] ??
                                            outlet.enabled
                                        return (
                                            <div
                                                className="flex items-center justify-between gap-3 py-2"
                                                key={outlet.id}
                                            >
                                                <div className="flex min-w-0 items-center gap-1">
                                                    {editingOutletId ===
                                                    outlet.id ? (
                                                        <Input
                                                            aria-label="Outlet name"
                                                            autoFocus
                                                            className="h-8"
                                                            disabled={
                                                                outletSaving
                                                            }
                                                            onChange={(event) =>
                                                                setOutletNameDraft(
                                                                    event.target
                                                                        .value
                                                                )
                                                            }
                                                            onKeyDown={(
                                                                event
                                                            ) => {
                                                                if (
                                                                    event.key ===
                                                                    'Enter'
                                                                )
                                                                    void handleOutletNameSave(
                                                                        outlet.id,
                                                                        outlet.name
                                                                    )
                                                                if (
                                                                    event.key ===
                                                                    'Escape'
                                                                )
                                                                    setEditingOutletId(
                                                                        null
                                                                    )
                                                            }}
                                                            value={
                                                                outletNameDraft
                                                            }
                                                        />
                                                    ) : (
                                                        <span className="font-medium text-sm">
                                                            {outlet.name}
                                                        </span>
                                                    )}
                                                    {editingOutletId ===
                                                    outlet.id ? (
                                                        <Button
                                                            aria-label={`Save ${outlet.name} name`}
                                                            disabled={
                                                                outletSaving
                                                            }
                                                            onClick={() =>
                                                                void handleOutletNameSave(
                                                                    outlet.id,
                                                                    outlet.name
                                                                )
                                                            }
                                                            size="icon-sm"
                                                            variant="ghost"
                                                        >
                                                            {outletSaving ? (
                                                                <LoaderCircleIcon className="animate-spin" />
                                                            ) : (
                                                                <CheckIcon />
                                                            )}
                                                        </Button>
                                                    ) : (
                                                        <Button
                                                            aria-label={`Rename ${outlet.name}`}
                                                            disabled={
                                                                status.mode !==
                                                                'lan'
                                                            }
                                                            onClick={() => {
                                                                setEditingOutletId(
                                                                    outlet.id
                                                                )
                                                                setOutletNameDraft(
                                                                    outlet.name
                                                                )
                                                                setOutletError(
                                                                    null
                                                                )
                                                            }}
                                                            size="icon-sm"
                                                            variant="ghost"
                                                        >
                                                            <PencilIcon />
                                                        </Button>
                                                    )}
                                                </div>
                                                <Switch
                                                    aria-label={`${outlet.name} power`}
                                                    checked={checked}
                                                    disabled={controlsDisabled}
                                                    onCheckedChange={(next) =>
                                                        void handleOutletChange(
                                                            outlet.id,
                                                            next
                                                        )
                                                    }
                                                />
                                            </div>
                                        )
                                    })}
                                </div>
                            ) : null}

                            {presented.supportsBrightness &&
                            presented.level !== undefined ? (
                                <DeviceControlSlider
                                    ariaLabel={`Brightness ${presented.level}%`}
                                    commitOnRelease={commitOnRelease}
                                    disabled={controlsDisabled}
                                    formatValue={(value) => `${value}%`}
                                    label="Brightness"
                                    max={100}
                                    min={0}
                                    onCommit={(value) =>
                                        void runCommand(
                                            brightnessPercentToPayload(
                                                value,
                                                brightnessRange(presented)
                                            )
                                        )
                                    }
                                    value={presented.level}
                                />
                            ) : null}

                            {presented.supportsColorTemp &&
                            presented.colorTemp !== undefined ? (
                                <DeviceControlSlider
                                    ariaLabel={`Color temperature ${colorTempLabel(presented.colorTemp)}`}
                                    commitOnRelease={commitOnRelease}
                                    disabled={controlsDisabled}
                                    formatValue={colorTempLabel}
                                    label="Color temperature"
                                    max={colorTempRange(presented).max}
                                    min={colorTempRange(presented).min}
                                    onCommit={(value) =>
                                        void runCommand(
                                            colorTempPayload(
                                                value,
                                                colorTempRange(presented)
                                            )
                                        )
                                    }
                                    value={presented.colorTemp}
                                />
                            ) : null}

                            {presented.supportsColor ? (
                                <div className="space-y-3">
                                    <div className="flex items-center justify-between text-sm">
                                        <span className="font-medium">
                                            Color
                                        </span>
                                        <span className="text-muted-foreground tabular-nums">
                                            {colorDraft}
                                        </span>
                                    </div>
                                    <input
                                        aria-label={`${presented.name} color`}
                                        className="h-10 w-full cursor-pointer rounded-sm border bg-transparent p-1 outline-none focus-visible:ring-3 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                                        disabled={controlsDisabled}
                                        onBlur={() => {
                                            if (!commitOnRelease) return
                                            const normalized =
                                                normalizeHex(colorDraft)
                                            if (normalized) {
                                                void runCommand(
                                                    colorHexPayload(normalized)
                                                )
                                            }
                                        }}
                                        onChange={(event) => {
                                            const next = event.target.value
                                            setColorDraft(next)
                                            if (!commitOnRelease) {
                                                void runCommand(
                                                    colorHexPayload(next)
                                                )
                                            }
                                        }}
                                        type="color"
                                        value={
                                            normalizeHex(colorDraft) ??
                                            '#FFFFFF'
                                        }
                                    />
                                </div>
                            ) : null}

                            {!presented.supportsBrightness &&
                            !presented.supportsColorTemp &&
                            !presented.supportsColor &&
                            !(stripOutlets && stripOutlets.length > 0) ? (
                                <div>
                                    <p className="font-medium text-sm">
                                        Current reading
                                    </p>
                                    <p className="mt-1 text-muted-foreground text-sm">
                                        {presented.summary}
                                    </p>
                                </div>
                            ) : null}

                            {commandError ? (
                                <Notice
                                    description={commandError.message}
                                    {...(commandError instanceof
                                    UnconfirmedCommandError
                                        ? {
                                              title: 'Change not confirmed',
                                              tone: 'warning',
                                          }
                                        : {
                                              title: 'Couldn’t change the Device',
                                              tone: 'destructive',
                                          })}
                                />
                            ) : null}
                            {outletError ? (
                                <Notice
                                    description={outletError.message}
                                    title="Couldn’t rename the outlet"
                                    tone="destructive"
                                />
                            ) : null}
                        </CardContent>
                    </Card>

                    <Card>
                        <CardHeader>
                            <CardTitle>Current state</CardTitle>
                            <CardDescription>
                                {controlsDisabled
                                    ? 'Last known values from the Controller.'
                                    : 'Latest values from the Controller.'}
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            {stateEntries.length > 0 ? (
                                stateEntries.map(([key, value], index) => (
                                    <div key={key}>
                                        {index > 0 ? (
                                            <Separator className="mb-4" />
                                        ) : null}
                                        <MetadataRow
                                            label={formatStateKey(key)}
                                            muted={controlsDisabled}
                                            value={formatStateValue(value)}
                                        />
                                    </div>
                                ))
                            ) : (
                                <p className="text-muted-foreground text-sm">
                                    The Device hasn’t reported any values yet.
                                </p>
                            )}
                        </CardContent>
                    </Card>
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
                                ) : presented.online ? (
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
                                        {presented.name}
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
                                                disabled={status.mode !== 'lan'}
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
                                                {nameError ? (
                                                    <Notice
                                                        className="mt-3"
                                                        description={
                                                            nameError.message
                                                        }
                                                        title="Couldn’t save the name"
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
                                                        disabled={
                                                            !nameDraft.trim() ||
                                                            nameSaving
                                                        }
                                                        type="submit"
                                                    >
                                                        {nameSaving ? (
                                                            <LoaderCircleIcon
                                                                className="animate-spin"
                                                                data-icon="inline-start"
                                                            />
                                                        ) : (
                                                            <CheckIcon data-icon="inline-start" />
                                                        )}
                                                        {nameSaving
                                                            ? 'Saving…'
                                                            : 'Save name'}
                                                    </Button>
                                                </DialogFooter>
                                            </form>
                                        </DialogContent>
                                    </Dialog>
                                </div>
                                {status.mode === 'relay' ? (
                                    <p className="text-muted-foreground text-xs">
                                        Renaming works only on your Home
                                        network.
                                    </p>
                                ) : null}
                            </div>
                            <MetadataRow
                                label="Type"
                                value={formatStateKey(presented.type)}
                            />
                            <MetadataRow
                                label="Protocol"
                                value={protocolLabel}
                            />
                            <MetadataRow
                                label="Model"
                                value={presented.model ?? 'Unknown'}
                            />
                            <MetadataRow
                                label="Manufacturer"
                                value={presented.manufacturer}
                            />
                            <div className="space-y-2">
                                <span className="text-muted-foreground text-sm">
                                    Room
                                </span>
                                <DropdownMenu>
                                    <DropdownMenuTrigger asChild>
                                        <Button
                                            className="w-full justify-between"
                                            disabled={
                                                status.mode !== 'lan' ||
                                                roomsLoading ||
                                                roomPatching
                                            }
                                            size="sm"
                                            variant="outline"
                                        >
                                            {status.mode === 'lan' &&
                                            roomsLoading
                                                ? 'Loading Rooms…'
                                                : roomPatching
                                                  ? 'Saving…'
                                                  : roomLabel}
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
                                                    value === 'unassigned'
                                                        ? null
                                                        : value
                                                )
                                            }
                                            value={
                                                presented.roomId ?? 'unassigned'
                                            }
                                        >
                                            <DropdownMenuRadioItem value="unassigned">
                                                No Room
                                            </DropdownMenuRadioItem>
                                            {rooms.map((room) => (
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
                                {status.mode === 'relay' ? (
                                    <p className="text-muted-foreground text-xs">
                                        Changing the Room works only on your
                                        Home network.
                                    </p>
                                ) : null}
                                {roomsError ? (
                                    <Notice
                                        description={roomsError.message}
                                        title="Couldn’t load the Rooms"
                                        tone="destructive"
                                    />
                                ) : null}
                                {roomError ? (
                                    <Notice
                                        description={roomError.message}
                                        title="Couldn’t change the Room"
                                        tone="destructive"
                                    />
                                ) : null}
                            </div>
                            <MetadataRow
                                label="Device ID"
                                mono
                                value={presented.id}
                            />
                        </CardContent>
                    </Card>

                    <Card>
                        <CardHeader>
                            <CardTitle>Connection</CardTitle>
                            <CardDescription>
                                How this dashboard reaches your Controller.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-3 text-sm">
                            <div className="flex items-center gap-2 text-muted-foreground">
                                <RadioTowerIcon className="size-4" />
                                <span>
                                    {status.label} ·{' '}
                                    {stale ? 'Last known' : presented.lastSeen}
                                </span>
                            </div>
                            {presented.battery !== undefined ? (
                                <div className="flex items-center gap-2 text-muted-foreground">
                                    <DeviceBatteryIcon
                                        className="size-4"
                                        device={presented}
                                        level={presented.battery}
                                    />
                                    <span className="tabular-nums">
                                        {presented.battery}%
                                    </span>
                                </div>
                            ) : null}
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
                                    if (!forgetting) {
                                        setForgetOpen(open)
                                        if (!open) setForgetError(null)
                                    }
                                }}
                                open={forgetOpen}
                            >
                                <AlertDialogTrigger asChild>
                                    <Button
                                        disabled={status.mode !== 'lan'}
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
                                            Remove {presented.name} from this
                                            Home?
                                        </AlertDialogTitle>
                                        <AlertDialogDescription>
                                            It will need to be set up again
                                            before you can use it.{' '}
                                            {isMatter
                                                ? 'On a power strip, this removes every outlet.'
                                                : 'If it runs on a battery, you may need to wake it first.'}
                                        </AlertDialogDescription>
                                    </AlertDialogHeader>
                                    {forgetError ? (
                                        <Notice
                                            description={forgetError.message}
                                            title={`Couldn’t remove ${presented.name}`}
                                            tone="destructive"
                                        />
                                    ) : null}
                                    <AlertDialogFooter>
                                        <AlertDialogCancel
                                            disabled={forgetting}
                                        >
                                            Cancel
                                        </AlertDialogCancel>
                                        <Button
                                            disabled={forgetting}
                                            onClick={() =>
                                                void forgetCurrentDevice()
                                            }
                                            variant="destructive"
                                        >
                                            {forgetting ? (
                                                <LoaderCircleIcon
                                                    className="animate-spin"
                                                    data-icon="inline-start"
                                                />
                                            ) : (
                                                <Trash2Icon data-icon="inline-start" />
                                            )}
                                            {forgetting
                                                ? 'Removing…'
                                                : `Remove ${presented.name}`}
                                        </Button>
                                    </AlertDialogFooter>
                                </AlertDialogContent>
                            </AlertDialog>
                            {status.mode === 'relay' ? (
                                <p className="mt-2 text-muted-foreground text-xs">
                                    Removing a Device works only on your Home
                                    network.
                                </p>
                            ) : null}
                        </CardContent>
                    </Card>
                </div>
            </PageColumns>
        </Page>
    )
}

function DeviceDetailSkeleton() {
    return (
        <Page>
            <div className="space-y-3">
                <BackLink href="/devices" label="All Devices" />
                <Skeleton className="h-9 w-56" />
                <Skeleton className="h-4 w-72 max-w-full" />
            </div>
            <PageColumns>
                <Skeleton className="h-80" />
                <Skeleton className="h-64" />
            </PageColumns>
        </Page>
    )
}

function DetailState({
    title,
    description,
    action,
    icon: Icon,
    href,
    onAction,
}: {
    title: string
    description: string
    action: string
    icon: typeof RadioTowerIcon
    href?: string
    onAction?: () => void
}) {
    const actionButton = href ? (
        <Button asChild size="sm" variant="outline">
            <Link href={href}>
                <ArrowLeftIcon data-icon="inline-start" />
                {action}
            </Link>
        </Button>
    ) : (
        <Button onClick={onAction} size="sm" variant="outline">
            <RefreshCwIcon data-icon="inline-start" />
            {action}
        </Button>
    )

    return (
        <Card>
            <Empty>
                <EmptyHeader>
                    <EmptyMedia variant="icon">
                        <Icon />
                    </EmptyMedia>
                    <EmptyTitle>{title}</EmptyTitle>
                    <EmptyDescription>{description}</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>{actionButton}</EmptyContent>
            </Empty>
        </Card>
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

function formatStateKey(key: string): string {
    return key
        .replaceAll(/([a-z])([A-Z])/g, '$1 $2')
        .replaceAll('_', ' ')
        .replace(/^./, (character) => character.toUpperCase())
}

function formatStateValue(value: unknown): string {
    if (value === null) {
        return 'Unknown'
    }

    if (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
    ) {
        return String(value)
    }

    if (Array.isArray(value)) {
        return `${value.length} values`
    }

    return 'Structured value'
}
