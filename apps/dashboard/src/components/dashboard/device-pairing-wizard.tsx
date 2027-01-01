'use client'

import {
    addDeviceCopy,
    COMMISSIONING_STEP_LABELS,
    CONTROLLER_UNREACHABLE,
    connectionCopy,
    failureTitle,
    matterNeedsHomeNetworkCopy,
    NO_ROOM,
    readMatterCode,
    roomChoiceMissing,
    useController,
    useDevicePairing,
} from '@nemu/controller'
import {
    COMMISSIONING_STEPS,
    type CommissioningProgress,
    type Device,
    type Room,
} from '@nemu/protocol'
import { Badge } from '@nemu/ui/components/badge'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardFooter,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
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
import {
    CheckIcon,
    ChevronDownIcon,
    CircleCheckIcon,
    CircleDotIcon,
    CircleIcon,
    HouseIcon,
    LightbulbIcon,
    LoaderCircleIcon,
    type LucideIcon,
    RadioTowerIcon,
    RefreshCwIcon,
    ScanLineIcon,
    ServerOffIcon,
    TriangleAlertIcon,
} from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useRef, useState } from 'react'
import { TryAgain } from '~/components/states'
import { presentDevice } from '~/lib/device-presentation'
import { DeviceIcon } from './device-icon'
import { isConnected } from './device-states'
import { Page, PageColumns } from './page'
import { PageHeader } from './page-header'

const NO_ROOM_VALUE = 'no-room'
const zigbeeStepLabels = ['Prepare', 'Search', 'Set up'] as const

export function DevicePairingWizard() {
    const pairing = useDevicePairing()
    const router = useRouter()
    const [name, setName] = useState('')
    const [roomId, setRoomId] = useState<string | null>(null)
    const [matterCode, setMatterCode] = useState('')
    const [wifiName, setWifiName] = useState('')
    const [wifiPassword, setWifiPassword] = useState('')
    const [useSavedWifi, setUseSavedWifi] = useState(true)
    const [manualCode, setManualCode] = useState(false)
    const [offeredWifi, setOfferedWifi] = useState(false)

    useEffect(() => {
        if (pairing.selectedDevice) {
            setName(pairing.selectedDevice.name)
            setRoomId(pairing.selectedDevice.roomId ?? null)
        }
    }, [pairing.selectedDevice])

    const reachable = isConnected(pairing.status)
    const savedWifi = pairing.savedWifi
    const hasSavedWifi = savedWifi?.configured === true

    async function saveDevice() {
        const trimmedName = name.trim()
        if (!trimmedName) return

        try {
            const updated = await pairing.configureDevice({
                name: trimmedName,
                roomId,
            })
            router.push(`/devices/${updated.id}`)
        } catch {}
    }

    function startZigbee() {
        void pairing.startDiscovery()
    }

    function beginMatterCommission(includeWifi: boolean) {
        const reading = readMatterCode(matterCode)
        if (!reading.ok) return
        const usingSaved = includeWifi && useSavedWifi && hasSavedWifi
        const typedName = wifiName.trim()
        const sendTyped = includeWifi && !usingSaved && typedName.length > 0
        setOfferedWifi(includeWifi)
        const request = {
            code: reading.code,
            wifiSsid: sendTyped ? typedName : undefined,
            wifiPassword: sendTyped ? wifiPassword : undefined,
        }
        void pairing.startMatterCommission(request)
    }

    const zigbeeStep =
        pairing.phase === 'idle' || pairing.phase === 'error'
            ? 0
            : pairing.phase === 'discovering'
              ? 1
              : 2

    return (
        <Page>
            <PageHeader
                back={{
                    href: '/devices',
                    label: 'All Devices',
                    onNavigate: pairing.reset,
                }}
                description="Add a Matter or Zigbee Device to this Home."
                title="Add Device"
            />

            <NothingStartsNotice />

            {pairing.pairingKind === 'zigbee' && pairing.phase !== 'error' ? (
                <StepIndicator currentStep={zigbeeStep} />
            ) : null}

            {pairing.pairingKind === 'unset' ? (
                <ChooseProtocolStep
                    onChooseMatter={pairing.chooseMatter}
                    onChooseZigbee={pairing.chooseZigbee}
                />
            ) : null}

            {pairing.pairingKind === 'zigbee' && pairing.phase === 'idle' ? (
                <ZigbeePrepareStep
                    onBack={pairing.reset}
                    onStart={startZigbee}
                    reachable={reachable}
                />
            ) : null}

            {pairing.pairingKind === 'matter' &&
            pairing.phase === 'idle' &&
            pairing.matterNeedsHomeNetwork ? (
                <MatterNeedsHomeNetwork onBack={pairing.reset} />
            ) : null}

            {pairing.pairingKind === 'matter' &&
            pairing.phase === 'idle' &&
            !pairing.matterNeedsHomeNetwork &&
            pairing.matterStep === 'ready' ? (
                <MatterReadyStep
                    onBack={pairing.reset}
                    onNext={() => pairing.setMatterStep('scan')}
                />
            ) : null}

            {pairing.pairingKind === 'matter' &&
            pairing.phase === 'idle' &&
            !pairing.matterNeedsHomeNetwork &&
            pairing.matterStep === 'scan' ? (
                <MatterScanStep
                    code={matterCode}
                    manual={manualCode}
                    onBack={() => pairing.setMatterStep('ready')}
                    onCodeChange={setMatterCode}
                    onContinue={() => pairing.setMatterStep('wifi')}
                    onManualChange={setManualCode}
                />
            ) : null}

            {pairing.pairingKind === 'matter' &&
            pairing.phase === 'idle' &&
            !pairing.matterNeedsHomeNetwork &&
            pairing.matterStep === 'wifi' ? (
                <MatterWifiStep
                    hasSavedWifi={hasSavedWifi}
                    networkName={savedWifi?.networkName}
                    onBack={() => pairing.setMatterStep('scan')}
                    onPasswordChange={setWifiPassword}
                    onSkip={() => beginMatterCommission(false)}
                    onStart={() => beginMatterCommission(true)}
                    onUseSavedChange={setUseSavedWifi}
                    onWifiNameChange={setWifiName}
                    reachable={reachable}
                    useSaved={useSavedWifi && hasSavedWifi}
                    wifiName={wifiName}
                    wifiPassword={wifiPassword}
                />
            ) : null}

            {pairing.phase === 'discovering' &&
            pairing.pairingKind === 'matter' ? (
                <MatterConnectingStep
                    onCancel={pairing.reset}
                    progress={pairing.commissioningStep}
                    sendingWifi={offeredWifi}
                />
            ) : null}

            {pairing.phase === 'discovering' &&
            pairing.pairingKind === 'zigbee' ? (
                <ZigbeeDiscoverStep
                    devices={pairing.discoveredDevices}
                    onCancel={pairing.reset}
                    onSelect={(device) => void pairing.selectDevice(device)}
                    secondsRemaining={pairing.secondsRemaining}
                />
            ) : null}

            {pairing.phase === 'configuring' ||
            pairing.phase === 'saving' ||
            pairing.phase === 'success' ? (
                <ConfigureStep
                    error={pairing.error}
                    isSaving={pairing.phase === 'saving'}
                    name={name}
                    onNameChange={setName}
                    onReloadRooms={async () => {
                        if (pairing.selectedDevice) {
                            await pairing.selectDevice(pairing.selectedDevice)
                        }
                    }}
                    onRoomChange={setRoomId}
                    onSave={() => void saveDevice()}
                    reachable={reachable}
                    roomId={roomId}
                    rooms={pairing.rooms}
                    roomsError={pairing.roomsError}
                    roomsLoading={pairing.roomsLoading}
                    selectedDevice={pairing.selectedDevice}
                />
            ) : null}

            {pairing.phase === 'error' ? (
                <ErrorStep
                    message={
                        pairing.error?.message ??
                        'Put the Device back in pairing mode and try again.'
                    }
                    onReset={pairing.reset}
                    onRetry={() => {
                        if (pairing.pairingKind === 'matter') {
                            beginMatterCommission(offeredWifi)
                            return
                        }
                        startZigbee()
                    }}
                    reachable={reachable}
                />
            ) : null}
        </Page>
    )
}

function NothingStartsNotice() {
    const { reprobe, status } = useController()
    if (status.mode === 'probing') {
        return (
            <Notice
                busy
                description={connectionCopy.probing.detail}
                title={connectionCopy.probing.label}
            />
        )
    }
    if (status.mode !== 'offline') return null
    return (
        <Notice
            action={<TryAgain onClick={reprobe} />}
            description="A Device can’t be added until it’s back."
            icon={ServerOffIcon}
            title={CONTROLLER_UNREACHABLE}
            tone="warning"
        />
    )
}

function ChooseProtocolStep({
    onChooseMatter,
    onChooseZigbee,
}: {
    onChooseMatter: () => void
    onChooseZigbee: () => void
}) {
    return (
        <div className="grid gap-4 md:grid-cols-2">
            <button
                className="flex flex-col items-start rounded-sm bg-card p-6 text-left outline-none ring-1 ring-foreground/10 transition-colors hover:ring-foreground/20 focus-visible:ring-3 focus-visible:ring-ring"
                onClick={onChooseMatter}
                type="button"
            >
                <div className="mb-3 flex size-10 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                    <ScanLineIcon className="size-5" />
                </div>
                <h2 className="font-heading font-medium text-base">
                    {addDeviceCopy.matter}
                </h2>
                <p className="mt-1 text-muted-foreground text-sm leading-relaxed">
                    {addDeviceCopy.matterLogo} Scan a code to add lights, plugs
                    and power strips.
                </p>
            </button>
            <button
                className="flex flex-col items-start rounded-sm bg-card p-6 text-left outline-none ring-1 ring-foreground/10 transition-colors hover:ring-foreground/20 focus-visible:ring-3 focus-visible:ring-ring"
                onClick={onChooseZigbee}
                type="button"
            >
                <div className="mb-3 flex size-10 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                    <RadioTowerIcon className="size-5" />
                </div>
                <h2 className="font-heading font-medium text-base">
                    {addDeviceCopy.zigbee}
                </h2>
                <p className="mt-1 text-muted-foreground text-sm leading-relaxed">
                    The Device blinks near the Controller while it joins your
                    Home.
                </p>
            </button>
        </div>
    )
}

function ZigbeePrepareStep({
    reachable,
    onStart,
    onBack,
}: {
    reachable: boolean
    onStart: () => void
    onBack: () => void
}) {
    return (
        <PageColumns>
            <Card className="min-h-80 justify-between">
                <CardHeader className="text-center">
                    <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                        <RadioTowerIcon className="size-5" />
                    </div>
                    <CardTitle>
                        <h2>Get the Device ready</h2>
                    </CardTitle>
                    <CardDescription className="mx-auto max-w-sm leading-relaxed">
                        {addDeviceCopy.zigbeeReady}
                    </CardDescription>
                </CardHeader>
                <CardFooter className="justify-between border-t">
                    <Button onClick={onBack} variant="ghost">
                        Back
                    </Button>
                    <Button disabled={!reachable} onClick={onStart}>
                        <RadioTowerIcon data-icon="inline-start" />
                        Start searching
                    </Button>
                </CardFooter>
            </Card>
            <ZigbeeTips />
        </PageColumns>
    )
}

function MatterNeedsHomeNetwork({ onBack }: { onBack: () => void }) {
    return (
        <Card>
            <CardHeader className="text-center">
                <CardTitle>
                    <h2>{matterNeedsHomeNetworkCopy.title}</h2>
                </CardTitle>
                <CardDescription className="mx-auto max-w-md leading-relaxed">
                    {matterNeedsHomeNetworkCopy.description}
                </CardDescription>
            </CardHeader>
            <CardFooter className="border-t">
                <Button onClick={onBack} variant="ghost">
                    Back
                </Button>
            </CardFooter>
        </Card>
    )
}

function MatterReadyStep({
    onNext,
    onBack,
}: {
    onNext: () => void
    onBack: () => void
}) {
    return (
        <Card>
            <CardHeader className="text-center">
                <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                    <LightbulbIcon className="size-5" />
                </div>
                <CardTitle>
                    <h2>Get the Device ready</h2>
                </CardTitle>
                <CardDescription className="mx-auto max-w-md leading-relaxed">
                    Put the Device in pairing mode (usually a reset until a
                    light blinks) and keep it near the Controller.
                </CardDescription>
            </CardHeader>
            <CardFooter className="justify-between border-t">
                <Button onClick={onBack} variant="ghost">
                    Back
                </Button>
                <Button onClick={onNext}>Next</Button>
            </CardFooter>
        </Card>
    )
}

function MatterScanStep({
    code,
    manual,
    onCodeChange,
    onManualChange,
    onContinue,
    onBack,
}: {
    code: string
    manual: boolean
    onCodeChange: (code: string) => void
    onManualChange: (manual: boolean) => void
    onContinue: () => void
    onBack: () => void
}) {
    const reading = readMatterCode(code)
    const problem = reading.ok ? null : reading.problem

    return (
        <Card>
            <CardHeader className="text-center">
                <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                    <ScanLineIcon className="size-5" />
                </div>
                <CardTitle>
                    <h2>Scan the code</h2>
                </CardTitle>
                <CardDescription className="mx-auto max-w-md leading-relaxed">
                    Point the camera at the Matter QR code on the Device or its
                    packaging.
                </CardDescription>
            </CardHeader>
            <CardContent className="mx-auto w-full max-w-md space-y-4">
                <div className="flex flex-col items-center gap-3">
                    <MatterQrScanButton onCode={onCodeChange} />
                </div>
                {manual ? (
                    <div className="grid gap-2">
                        <label
                            className="font-medium text-sm"
                            htmlFor="matter-code"
                        >
                            Pairing code
                        </label>
                        <Input
                            aria-describedby={
                                problem ? 'matter-code-error' : undefined
                            }
                            aria-invalid={problem !== null}
                            autoComplete="off"
                            id="matter-code"
                            onChange={(event) =>
                                onCodeChange(event.target.value)
                            }
                            placeholder="11-digit code"
                            value={code}
                        />
                    </div>
                ) : (
                    <div className="text-center">
                        <Button
                            onClick={() => onManualChange(true)}
                            variant="ghost"
                        >
                            Enter a code instead
                        </Button>
                    </div>
                )}
                {problem ? (
                    <p
                        className="text-center text-muted-foreground text-sm"
                        id="matter-code-error"
                        role="alert"
                    >
                        {problem}
                    </p>
                ) : null}
                {reading.ok ? (
                    <p className="text-center text-muted-foreground text-sm">
                        Code ready
                    </p>
                ) : null}
            </CardContent>
            <CardFooter className="justify-between border-t">
                <Button onClick={onBack} variant="ghost">
                    Back
                </Button>
                <Button disabled={!reading.ok} onClick={onContinue}>
                    Next
                </Button>
            </CardFooter>
        </Card>
    )
}

function MatterWifiStep({
    hasSavedWifi,
    networkName,
    useSaved,
    wifiName,
    wifiPassword,
    reachable,
    onWifiNameChange,
    onPasswordChange,
    onUseSavedChange,
    onStart,
    onSkip,
    onBack,
}: {
    hasSavedWifi: boolean
    networkName?: string
    useSaved: boolean
    wifiName: string
    wifiPassword: string
    reachable: boolean
    onWifiNameChange: (value: string) => void
    onPasswordChange: (value: string) => void
    onUseSavedChange: (value: boolean) => void
    onStart: () => void
    onSkip: () => void
    onBack: () => void
}) {
    const canStart = reachable && (useSaved || wifiName.trim().length > 0)

    return (
        <Card>
            <CardHeader className="text-center">
                <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                    <HouseIcon className="size-5" />
                </div>
                <CardTitle>
                    <h2>Home Wi-Fi</h2>
                </CardTitle>
                <CardDescription className="mx-auto max-w-md leading-relaxed">
                    New Devices need a 2.4 GHz network. Skip this if the Device
                    is already on your Home network.
                </CardDescription>
            </CardHeader>
            <CardContent className="mx-auto w-full max-w-md space-y-4">
                {hasSavedWifi ? (
                    <button
                        aria-pressed={useSaved}
                        className={`w-full rounded-sm border p-4 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring ${
                            useSaved ? 'border-primary bg-primary/5' : ''
                        }`}
                        onClick={() => onUseSavedChange(true)}
                        type="button"
                    >
                        <p className="font-medium">Use the saved Home Wi-Fi</p>
                        {networkName ? (
                            <p className="mt-1 text-muted-foreground text-sm">
                                {networkName}
                            </p>
                        ) : null}
                    </button>
                ) : null}
                <div className="grid gap-2">
                    {hasSavedWifi ? (
                        <Button
                            onClick={() => onUseSavedChange(false)}
                            variant="ghost"
                        >
                            Use a different network
                        </Button>
                    ) : null}
                    {!useSaved ? (
                        <>
                            <label
                                className="font-medium text-sm"
                                htmlFor="matter-wifi-name"
                            >
                                2.4 GHz network
                            </label>
                            <Input
                                autoComplete="off"
                                id="matter-wifi-name"
                                onChange={(event) =>
                                    onWifiNameChange(event.target.value)
                                }
                                placeholder="Network name"
                                value={wifiName}
                            />
                            <label
                                className="font-medium text-sm"
                                htmlFor="matter-wifi-password"
                            >
                                Password
                            </label>
                            <Input
                                autoComplete="off"
                                id="matter-wifi-password"
                                onChange={(event) =>
                                    onPasswordChange(event.target.value)
                                }
                                placeholder="Password"
                                type="password"
                                value={wifiPassword}
                            />
                        </>
                    ) : null}
                </div>
            </CardContent>
            <CardFooter className="justify-between border-t">
                <Button onClick={onBack} variant="ghost">
                    Back
                </Button>
                <div className="flex gap-2">
                    <Button disabled={!canStart} onClick={onStart}>
                        Connect
                    </Button>
                    <Button
                        disabled={!reachable}
                        onClick={onSkip}
                        variant="ghost"
                    >
                        Already on this network
                    </Button>
                </div>
            </CardFooter>
        </Card>
    )
}

function MatterConnectingStep({
    progress,
    sendingWifi,
    onCancel,
}: {
    onCancel: () => void
    progress: CommissioningProgress | null
    sendingWifi: boolean
}) {
    const current =
        progress === null || progress.status === 'completed'
            ? null
            : progress.step
    const steps = COMMISSIONING_STEPS.filter(
        (step) =>
            step !== 'configuring_network' ||
            sendingWifi ||
            current === 'configuring_network'
    )
    const currentIndex =
        progress?.status === 'completed'
            ? steps.length
            : current === null
              ? 0
              : steps.indexOf(current)

    return (
        <Card>
            <CardHeader className="text-center">
                <LoaderCircleIcon
                    aria-hidden
                    className="mx-auto mb-3 size-5 animate-spin text-primary"
                />
                <CardTitle>
                    <h2>Connecting…</h2>
                </CardTitle>
                <CardDescription>
                    This can take up to a minute. {addDeviceCopy.keepNear}
                </CardDescription>
            </CardHeader>
            <CardContent className="mx-auto w-full max-w-md">
                <ol className="space-y-4">
                    {steps.map((step, index) => {
                        const state = stepState(index, currentIndex)
                        return (
                            <li
                                aria-current={
                                    state === 'current' ? 'step' : undefined
                                }
                                className="flex items-center gap-3"
                                key={step}
                            >
                                <StepMark state={state} />
                                <span
                                    className={`text-sm ${
                                        state === 'upcoming'
                                            ? 'text-muted-foreground'
                                            : 'font-medium'
                                    }`}
                                >
                                    {COMMISSIONING_STEP_LABELS[step]}
                                </span>
                            </li>
                        )
                    })}
                </ol>
            </CardContent>
            <CardFooter className="justify-center border-t">
                <Button onClick={onCancel} variant="outline">
                    Cancel
                </Button>
            </CardFooter>
        </Card>
    )
}

type StepState = 'done' | 'current' | 'upcoming'

const STEP_ICON: Record<StepState, { icon: LucideIcon; color: string }> = {
    done: { icon: CircleCheckIcon, color: 'text-primary' },
    current: { icon: CircleDotIcon, color: 'text-foreground' },
    upcoming: { icon: CircleIcon, color: 'text-muted-foreground' },
}

function stepState(index: number, current: number): StepState {
    if (index < current) return 'done'
    return index === current ? 'current' : 'upcoming'
}

function StepMark({ state }: { state: StepState }) {
    const { icon: Icon, color } = STEP_ICON[state]
    return <Icon aria-hidden className={`size-5 shrink-0 ${color}`} />
}

function StepIndicator({ currentStep }: { currentStep: number }) {
    return (
        <ol className="grid grid-cols-3 gap-2">
            {zigbeeStepLabels.map((label, index) => (
                <li
                    aria-current={index === currentStep ? 'step' : undefined}
                    className="flex items-center gap-2"
                    key={label}
                >
                    <StepMark state={stepState(index, currentStep)} />
                    <span
                        className={`text-sm ${
                            index > currentStep
                                ? 'text-muted-foreground'
                                : 'font-medium'
                        }`}
                    >
                        {label}
                    </span>
                    {index < zigbeeStepLabels.length - 1 ? (
                        <span className="ml-auto hidden h-px flex-1 bg-border sm:block" />
                    ) : null}
                </li>
            ))}
        </ol>
    )
}

type BarcodeDetectorLike = {
    detect: (
        source: CanvasImageSource | ImageBitmap
    ) => Promise<Array<{ rawValue: string }>>
}

type BarcodeDetectorConstructor = new (options?: {
    formats?: string[]
}) => BarcodeDetectorLike

function getBarcodeDetector(): BarcodeDetectorConstructor | null {
    if (typeof window === 'undefined') return null
    const ctor = (window as { BarcodeDetector?: BarcodeDetectorConstructor })
        .BarcodeDetector
    return ctor ?? null
}

function MatterQrScanButton({ onCode }: { onCode: (code: string) => void }) {
    const [scanning, setScanning] = useState(false)
    const [supported, setSupported] = useState<boolean | null>(null)
    const [problem, setProblem] = useState<string | null>(null)
    const [cameraSupported, setCameraSupported] = useState(false)
    const videoRef = useRef<HTMLVideoElement | null>(null)
    const streamRef = useRef<MediaStream | null>(null)
    const startingScanRef = useRef(false)
    const fileInputRef = useRef<HTMLInputElement | null>(null)

    useEffect(() => {
        setSupported(getBarcodeDetector() !== null)
        setCameraSupported(
            getBarcodeDetector() !== null &&
                typeof navigator !== 'undefined' &&
                !!navigator.mediaDevices?.getUserMedia
        )
    }, [])

    const stopScan = useCallbackStable(() => {
        for (const track of streamRef.current?.getTracks() ?? []) {
            track.stop()
        }
        streamRef.current = null
        setScanning(false)
    })

    useEffect(() => stopScan, [stopScan])

    async function startCameraScan() {
        if (startingScanRef.current || scanning || streamRef.current) return
        startingScanRef.current = true
        setProblem(null)
        const Detector = getBarcodeDetector()
        if (!Detector) {
            startingScanRef.current = false
            return
        }
        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                video: { facingMode: 'environment' },
            })
            streamRef.current = stream
            setScanning(true)
            await new Promise((resolve) => setTimeout(resolve, 50))
            const video = videoRef.current
            if (!video) {
                stopScan()
                return
            }
            video.srcObject = stream
            await video.play()
            const detector = new Detector({ formats: ['qr_code'] })
            const poll = setInterval(async () => {
                if (!streamRef.current) {
                    clearInterval(poll)
                    return
                }
                try {
                    const codes = await detector.detect(video)
                    const match = codes.find((item) =>
                        item.rawValue.toUpperCase().startsWith('MT:')
                    )
                    if (match) {
                        clearInterval(poll)
                        onCode(match.rawValue)
                        stopScan()
                    }
                } catch {}
            }, 300)
        } catch {
            stopScan()
            setCameraSupported(false)
            setProblem(
                'The camera isn’t available. Choose a photo of the code or enter it instead.'
            )
        } finally {
            startingScanRef.current = false
        }
    }

    async function scanFile(file: File) {
        const Detector = getBarcodeDetector()
        if (!Detector) return
        setProblem(null)
        const codes = await createImageBitmap(file)
            .then((bitmap) =>
                new Detector({ formats: ['qr_code'] }).detect(bitmap)
            )
            .catch(() => [])
        const match = codes.find((item) =>
            item.rawValue.toUpperCase().startsWith('MT:')
        )
        if (match) onCode(match.rawValue)
        else {
            setProblem(
                'No Matter QR code was found in that photo. Try another one or enter the code instead.'
            )
        }
    }

    if (supported === false) {
        return (
            <p className="text-center text-muted-foreground text-sm">
                This browser can’t scan a QR code. Enter the pairing code
                instead.
            </p>
        )
    }

    return (
        <>
            <Button
                onClick={() => {
                    if (scanning) {
                        stopScan()
                    } else if (cameraSupported) {
                        void startCameraScan()
                    } else {
                        fileInputRef.current?.click()
                    }
                }}
                size="lg"
                type="button"
                variant="outline"
            >
                <ScanLineIcon data-icon="inline-start" />
                {scanning
                    ? 'Stop'
                    : cameraSupported
                      ? 'Scan QR code'
                      : 'Choose a photo'}
            </Button>
            <input
                accept="image/*"
                capture="environment"
                className="hidden"
                onChange={(event) => {
                    const file = event.target.files?.[0]
                    if (file) void scanFile(file)
                    event.target.value = ''
                }}
                ref={fileInputRef}
                type="file"
            />
            {problem ? (
                <p
                    className="text-center text-muted-foreground text-sm"
                    role="alert"
                >
                    {problem}
                </p>
            ) : null}
            {scanning ? (
                <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-background/95 p-6">
                    <video
                        className="max-h-[70vh] w-full max-w-md rounded-sm"
                        muted
                        playsInline
                        ref={videoRef}
                    />
                    <p className="text-sm">
                        Point the camera at the Matter QR code
                    </p>
                    <Button onClick={stopScan} variant="outline">
                        Cancel
                    </Button>
                </div>
            ) : null}
        </>
    )
}

function useCallbackStable(fn: () => void) {
    const ref = useRef(fn)
    ref.current = fn
    return useCallback(() => {
        ref.current()
    }, [])
}

function ZigbeeDiscoverStep({
    devices,
    secondsRemaining,
    onCancel,
    onSelect,
}: {
    devices: Device[]
    secondsRemaining: number
    onCancel: () => void
    onSelect: (device: Device) => void
}) {
    return (
        <PageColumns>
            <Card className="min-h-96">
                <CardHeader>
                    <CardTitle>
                        <h2>Searching for Devices…</h2>
                    </CardTitle>
                    <CardDescription>{addDeviceCopy.keepNear}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-5">
                    <p className="text-muted-foreground text-xs tabular-nums">
                        {secondsRemaining > 0
                            ? `The Controller accepts new Zigbee Devices for ${formatCountdown(secondsRemaining)}.`
                            : 'Opening the Controller to new Zigbee Devices.'}
                    </p>
                    <div className="divide-y">
                        {devices.map((device) => (
                            <DiscoveredDevice
                                device={device}
                                key={device.id}
                                onSelect={() => onSelect(device)}
                            />
                        ))}
                    </div>
                </CardContent>
                <CardFooter className="mt-auto border-t">
                    <Button onClick={onCancel} variant="outline">
                        Cancel
                    </Button>
                </CardFooter>
            </Card>
            <ZigbeeTips />
        </PageColumns>
    )
}

function ConfigureStep({
    selectedDevice,
    rooms,
    roomsLoading,
    roomsError,
    name,
    roomId,
    isSaving,
    error,
    onNameChange,
    onRoomChange,
    onReloadRooms,
    onSave,
    reachable,
}: {
    onReloadRooms: () => Promise<void>
    reachable: boolean
    selectedDevice: Device | null
    rooms: Room[]
    roomsLoading: boolean
    roomsError: Error | null
    name: string
    roomId: string | null
    isSaving: boolean
    error: Error | null
    onNameChange: (name: string) => void
    onRoomChange: (roomId: string | null) => void
    onSave: () => void
}) {
    const selectedRoom = rooms.find((room) => room.id === roomId)
    const presented = selectedDevice ? presentDevice(selectedDevice) : null
    const typeLabel =
        presented?.outlets && presented.outlets.length > 0
            ? `Power strip · ${presented.outlets.length} outlets`
            : (selectedDevice?.model ?? selectedDevice?.type)

    return (
        <Card>
            <CardHeader>
                <CardTitle>
                    <h2>Name and Room</h2>
                </CardTitle>
                <CardDescription>
                    Give the Device a clear name and choose where it belongs.
                </CardDescription>
            </CardHeader>
            <CardContent className="w-full max-w-md space-y-5">
                {selectedDevice && presented ? (
                    <div className="flex items-center gap-3">
                        <div className="flex size-9 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                            <DeviceIcon category={presented.category} />
                        </div>
                        <div>
                            <p className="font-medium text-sm">
                                {selectedDevice.name}
                            </p>
                            <p className="text-muted-foreground text-xs">
                                {typeLabel}
                            </p>
                        </div>
                        <Badge className="ml-auto" variant="soft">
                            Joined
                        </Badge>
                    </div>
                ) : null}

                <div className="grid gap-2">
                    <label
                        className="font-medium text-sm"
                        htmlFor="device-name"
                    >
                        Device name
                    </label>
                    <Input
                        disabled={isSaving}
                        id="device-name"
                        onChange={(event) => onNameChange(event.target.value)}
                        value={name}
                    />
                </div>

                <div className="grid gap-2">
                    <span className="font-medium text-sm">Room</span>
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <Button
                                className="w-full justify-between"
                                disabled={
                                    roomsLoading ||
                                    isSaving ||
                                    roomsError !== null
                                }
                                variant="outline"
                            >
                                {roomsLoading
                                    ? 'Loading Rooms…'
                                    : (selectedRoom?.name ??
                                      (roomId ? 'Unknown' : NO_ROOM))}
                                <ChevronDownIcon />
                            </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                            align="start"
                            className="w-(--radix-dropdown-menu-trigger-width)"
                        >
                            <DropdownMenuLabel>Choose a Room</DropdownMenuLabel>
                            <DropdownMenuRadioGroup
                                onValueChange={(value) =>
                                    onRoomChange(
                                        value === NO_ROOM_VALUE ? null : value
                                    )
                                }
                                value={roomId ?? NO_ROOM_VALUE}
                            >
                                <DropdownMenuRadioItem value={NO_ROOM_VALUE}>
                                    {NO_ROOM}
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
                    {roomsError ? (
                        <Notice
                            action={<TryAgain onClick={onReloadRooms} />}
                            description={roomChoiceMissing.later}
                            title={failureTitle.loadRooms}
                            tone="destructive"
                        />
                    ) : null}
                </div>

                {error ? (
                    <Notice
                        description={error.message}
                        title={failureTitle.saveDevice}
                        tone="destructive"
                    />
                ) : null}
            </CardContent>
            <CardFooter className="border-t">
                <Button
                    busy={isSaving}
                    disabled={!name.trim() || isSaving || !reachable}
                    onClick={onSave}
                >
                    <CheckIcon data-icon="inline-start" />
                    {isSaving ? 'Saving…' : 'Save Device'}
                </Button>
            </CardFooter>
        </Card>
    )
}

function ErrorStep({
    message,
    reachable,
    onRetry,
    onReset,
}: {
    message: string
    reachable: boolean
    onRetry: () => void
    onReset: () => void
}) {
    return (
        <Card>
            <Empty failed>
                <EmptyHeader>
                    <EmptyMedia variant="icon">
                        <TriangleAlertIcon />
                    </EmptyMedia>
                    <EmptyTitle>{failureTitle.addDevice}</EmptyTitle>
                    <EmptyDescription>{message}</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                    <div className="flex flex-wrap justify-center gap-2">
                        <Button
                            disabled={!reachable}
                            onClick={onRetry}
                            size="sm"
                            variant="outline"
                        >
                            <RefreshCwIcon data-icon="inline-start" />
                            Try again
                        </Button>
                        <Button onClick={onReset} size="sm" variant="ghost">
                            Start over
                        </Button>
                    </div>
                </EmptyContent>
            </Empty>
        </Card>
    )
}

function DiscoveredDevice({
    device,
    onSelect,
}: {
    device: Device
    onSelect: () => void
}) {
    const presented = presentDevice(device)

    return (
        <div className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
            <div className="flex size-9 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                <DeviceIcon category={presented.category} />
            </div>
            <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-sm">{device.name}</p>
                <p className="truncate text-muted-foreground text-xs">
                    {device.model ?? device.type}
                </p>
            </div>
            <Button
                aria-label={`Set up ${device.name}`}
                onClick={onSelect}
                size="sm"
                variant="outline"
            >
                Set up
            </Button>
        </div>
    )
}

function ZigbeeTips() {
    return (
        <div className="space-y-4">
            <Card>
                <CardHeader>
                    <CardTitle>
                        <h2>Before you begin</h2>
                    </CardTitle>
                    <CardDescription>
                        A few steps help Devices join reliably.
                    </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                    <Tip
                        detail="Follow its reset instructions until the status light starts blinking."
                        number="1"
                        title="Reset the Device"
                    />
                    <Separator />
                    <Tip
                        detail="Place it within a few feet of your Controller."
                        number="2"
                        title="Bring it nearby"
                    />
                    <Separator />
                    <Tip
                        detail="Leave the Device powered until Nemu finishes setting it up."
                        number="3"
                        title="Keep it awake"
                    />
                </CardContent>
            </Card>
        </div>
    )
}

function Tip({
    number,
    title,
    detail,
}: {
    number: string
    title: string
    detail: string
}) {
    return (
        <div className="flex gap-3">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted font-medium text-xs">
                {number}
            </span>
            <div>
                <p className="font-medium text-sm">{title}</p>
                <p className="mt-0.5 text-muted-foreground text-xs leading-relaxed">
                    {detail}
                </p>
            </div>
        </div>
    )
}

function formatCountdown(seconds: number): string {
    const minutes = Math.floor(seconds / 60)
    const remainingSeconds = seconds % 60
    return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`
}
