import {
    COMMISSIONING_STEP_LABELS,
    commissioningFailedStepLabel,
    commissioningFailureGuidance,
    useDevicePairing,
} from '@nemu/controller'
import {
    COMMISSIONING_STEPS,
    type CommissioningProgress,
    type CommissioningStep,
    type Device,
} from '@nemu/protocol'
import { useRouter, useSegments } from 'expo-router'
import {
    Check,
    Circle,
    CircleDot,
    type LucideIcon,
    TriangleAlert,
} from 'lucide-react-native'
import { type ComponentType, type ReactNode, useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import { DevicesView, deviceIconKind } from '~/components/control-surface'
import {
    ControllerSheet,
    useControllerSheet,
} from '~/components/controller-sheet'
import { DeviceIconTile } from '~/components/device-icon'
import { DeviceNameAndRoom } from '~/components/device-setup'
import { useHomeControl } from '~/components/home-control'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Input } from '~/components/ui/input'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { readMatterCode } from '~/lib/matter-code'
import { addDeviceHref } from '~/lib/tab-routes'

export type CodeScanner = ComponentType<{ onCode: (data: string) => void }>

export function DevicesTab() {
    const { devices, live } = useHomeControl()
    const router = useRouter()
    const segments = useSegments()

    return (
        <View className="min-h-0 flex-1 gap-4">
            {live && devices?.length !== 0 ? (
                <View className="flex-row">
                    <Button
                        onPress={() => router.push(addDeviceHref(segments))}
                        title="Add Device"
                        variant="outline"
                    />
                </View>
            ) : null}
            <View className="min-h-0 flex-1">
                <DevicesView />
            </View>
        </View>
    )
}

export function AddDeviceSheet({
    Scanner,
    onClose,
}: {
    Scanner?: CodeScanner
    onClose: () => void
}) {
    const { status } = useHomeControl()

    return (
        <ControllerSheet
            detail={
                status.mode === 'probing'
                    ? 'Reconnecting to your Home…'
                    : undefined
            }
            onClose={onClose}
            title="Add Device"
        >
            <AddDeviceSteps onClose={onClose} Scanner={Scanner} />
        </ControllerSheet>
    )
}

function AddDeviceSteps({
    Scanner,
    onClose,
}: {
    Scanner?: CodeScanner
    onClose: () => void
}) {
    const { reachable } = useControllerSheet()
    const pairing = useDevicePairing()
    const { showNotice } = useHomeControl()
    const [notice, setNotice] = useState<string | null>(null)

    function cancel() {
        pairing.reset()
        setNotice('Cancelled. Nothing was added.')
    }

    function finished(name: string) {
        showNotice(`Added ${name}.`)
        onClose()
    }

    const step = (() => {
        const { phase, pairingKind, selectedDevice } = pairing
        if (
            selectedDevice &&
            (phase === 'configuring' ||
                phase === 'saving' ||
                phase === 'success')
        ) {
            return (
                <NameNewDevice device={selectedDevice} onFinished={finished} />
            )
        }
        if (phase === 'error') {
            const failed =
                pairing.commissioningStep?.status === 'failed'
                    ? pairing.commissioningStep
                    : null
            return (
                <Notice
                    description={
                        failed
                            ? `${commissioningFailedStepLabel(failed.step)} ${commissioningFailureGuidance(failed.reason)}`
                            : (pairing.error?.message ??
                              'Put the Device back in pairing mode and try again.')
                    }
                    title="Couldn’t add the Device"
                    tone="destructive"
                >
                    <Button
                        disabled={!reachable}
                        onPress={pairing.reset}
                        title="Start over"
                        variant="outline"
                    />
                </Notice>
            )
        }
        if (phase === 'discovering' && pairingKind === 'matter') {
            const step = pairing.commissioningStep
            return (
                <Working
                    detail="Keep the Device powered and near the Controller."
                    onCancel={cancel}
                    title={
                        step?.status === 'active'
                            ? COMMISSIONING_STEP_LABELS[step.step]
                            : step?.status === 'completed'
                              ? 'Connected'
                              : 'Starting…'
                    }
                >
                    {step ? <CommissioningSteps progress={step} /> : null}
                </Working>
            )
        }
        if (phase === 'discovering' && pairingKind === 'zigbee') {
            return (
                <ZigbeeSearch
                    devices={pairing.discoveredDevices}
                    onCancel={cancel}
                    onSelect={(device) => void pairing.selectDevice(device)}
                    secondsRemaining={pairing.secondsRemaining}
                />
            )
        }
        if (pairingKind === 'matter' && pairing.matterNeedsHomeNetwork) {
            return (
                <View className="gap-3">
                    <MatterNeedsHomeNetwork />
                    <View className="flex-row">
                        <Button
                            onPress={pairing.reset}
                            title="Back"
                            variant="outline"
                        />
                    </View>
                </View>
            )
        }
        if (pairingKind === 'matter') {
            return (
                <MatterCodeStep
                    onCode={(code) => {
                        setNotice(null)
                        void pairing.startMatterCommission({ code })
                    }}
                    Scanner={Scanner}
                    wifiConfigured={pairing.savedWifi?.configured}
                />
            )
        }
        if (pairingKind === 'zigbee') {
            return (
                <View className="gap-3">
                    <Text className="text-muted-foreground text-sm leading-relaxed">
                        Reset the Device until its light blinks, and keep it
                        near the Controller while it joins.
                    </Text>
                    <View className="flex-row">
                        <Button
                            disabled={!reachable}
                            onPress={() => {
                                setNotice(null)
                                void pairing.startDiscovery()
                            }}
                            title="Start searching"
                        />
                    </View>
                </View>
            )
        }
        return (
            <View className="gap-3">
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    What kind of Device is it? Look for the Matter logo on the
                    Device or its box.
                </Text>
                <View className="flex-row gap-2">
                    <Button
                        disabled={!reachable || pairing.matterNeedsHomeNetwork}
                        onPress={() => {
                            setNotice(null)
                            pairing.chooseMatter()
                        }}
                        title="Matter"
                        variant="outline"
                    />
                    <Button
                        disabled={!reachable}
                        onPress={() => {
                            setNotice(null)
                            pairing.chooseZigbee()
                        }}
                        title="Zigbee"
                        variant="outline"
                    />
                </View>
                {pairing.matterNeedsHomeNetwork ? (
                    <MatterNeedsHomeNetwork />
                ) : null}
            </View>
        )
    })()

    return (
        <>
            {notice ? (
                <Text
                    accessibilityLiveRegion="polite"
                    className="text-muted-foreground text-sm"
                >
                    {notice}
                </Text>
            ) : null}
            {step}
        </>
    )
}

function MatterNeedsHomeNetwork() {
    return (
        <Notice
            description="Matter Devices can only be added on your Home network, because the pairing code isn’t sent over Relay. Connect this phone to your Home network to add one."
            title="Matter needs the Home network"
            tone="warning"
        />
    )
}

function MatterCodeStep({
    Scanner,
    wifiConfigured,
    onCode,
}: {
    Scanner?: CodeScanner
    wifiConfigured: boolean | undefined
    onCode: (code: string) => void
}) {
    const { reachable } = useControllerSheet()
    const [typing, setTyping] = useState(Scanner === undefined)
    const [entry, setEntry] = useState('')
    const [scanProblem, setScanProblem] = useState<string | null>(null)
    const typed = readMatterCode(entry)

    function scanned(data: string) {
        if (!reachable) return
        const reading = readMatterCode(data)
        if (reading.ok) onCode(reading.code)
        else setScanProblem(reading.problem)
    }

    return (
        <View className="gap-4">
            <Text className="text-muted-foreground text-sm leading-relaxed">
                Put the Device in pairing mode, then scan its Matter QR code or
                type the 11-digit pairing code.
            </Text>
            {wifiConfigured === false ? (
                <Text className="text-muted-foreground text-xs leading-relaxed">
                    Wi‑Fi Devices need the Home Wi‑Fi saved on the Controller
                    first. An Owner can save it on the dashboard.
                </Text>
            ) : null}
            {Scanner && !typing ? (
                <View className="gap-3">
                    <Scanner onCode={scanned} />
                    {scanProblem ? (
                        <CodeProblem>{scanProblem}</CodeProblem>
                    ) : null}
                    <View className="flex-row">
                        <Button
                            disabled={!reachable}
                            onPress={() => setTyping(true)}
                            title="Enter the code instead"
                            variant="ghost"
                        />
                    </View>
                </View>
            ) : (
                <View className="gap-3">
                    <Input
                        accessibilityLabel="Pairing code"
                        autoCorrect={false}
                        editable={reachable}
                        inputMode="numeric"
                        onChangeText={setEntry}
                        placeholder="11-digit code"
                        value={entry}
                    />
                    {!typed.ok && typed.problem ? (
                        <CodeProblem>{typed.problem}</CodeProblem>
                    ) : null}
                    <View className="flex-row flex-wrap gap-2">
                        <Button
                            disabled={!reachable || !typed.ok}
                            onPress={() => typed.ok && onCode(typed.code)}
                            title="Add Device"
                        />
                        {Scanner ? (
                            <Button
                                disabled={!reachable}
                                onPress={() => setTyping(false)}
                                title="Scan instead"
                                variant="ghost"
                            />
                        ) : null}
                    </View>
                </View>
            )}
        </View>
    )
}

function CodeProblem({ children }: { children: string }) {
    return (
        <View className="flex-row gap-2">
            <TriangleAlert color={colors.destructive} size={16} />
            <Text
                accessibilityRole="alert"
                className="min-w-0 flex-1 text-sm leading-relaxed"
            >
                {children}
            </Text>
        </View>
    )
}

function Working({
    title,
    detail,
    onCancel,
    children,
}: {
    title: string
    detail: string
    onCancel: () => void
    children?: ReactNode
}) {
    const { reachable } = useControllerSheet()

    return (
        <View className="gap-3">
            <View className="flex-row items-center gap-3">
                <ActivityIndicator color={colors.primary} />
                <Text
                    accessibilityLiveRegion="polite"
                    className="min-w-0 flex-1 font-medium text-base"
                >
                    {title}
                </Text>
            </View>
            {children}
            <Text className="text-muted-foreground text-sm leading-relaxed">
                {detail}
            </Text>
            <View className="flex-row">
                <Button
                    disabled={!reachable}
                    onPress={onCancel}
                    title="Cancel"
                    variant="outline"
                />
            </View>
        </View>
    )
}

type StepState = 'done' | 'current' | 'upcoming'

function stepState(
    step: CommissioningStep,
    progress: CommissioningProgress
): StepState {
    if (progress.status === 'completed') return 'done'
    const at = COMMISSIONING_STEPS.indexOf(progress.step)
    const index = COMMISSIONING_STEPS.indexOf(step)
    if (index < at) return 'done'
    return index === at ? 'current' : 'upcoming'
}

const STEP_MARK: Record<
    StepState,
    { icon: LucideIcon; color: string; word: string }
> = {
    done: { icon: Check, color: colors.primary, word: 'done' },
    current: { icon: CircleDot, color: colors.foreground, word: 'in progress' },
    upcoming: {
        icon: Circle,
        color: colors.mutedForeground,
        word: 'not started',
    },
}

function CommissioningSteps({ progress }: { progress: CommissioningProgress }) {
    return (
        <View accessibilityLabel="Commissioning steps" className="gap-1">
            {COMMISSIONING_STEPS.map((step) => {
                const state = stepState(step, progress)
                const { icon: Icon, color, word } = STEP_MARK[state]
                const label = COMMISSIONING_STEP_LABELS[step]
                return (
                    <View
                        accessibilityLabel={`${label}, ${word}`}
                        accessible
                        className="flex-row items-center gap-2"
                        key={step}
                    >
                        <Icon color={color} size={16} />
                        <Text
                            className={
                                state === 'upcoming'
                                    ? 'text-muted-foreground text-sm'
                                    : 'text-sm'
                            }
                        >
                            {label}
                        </Text>
                    </View>
                )
            })}
        </View>
    )
}

function ZigbeeSearch({
    devices,
    secondsRemaining,
    onSelect,
    onCancel,
}: {
    devices: Device[]
    secondsRemaining: number
    onSelect: (device: Device) => void
    onCancel: () => void
}) {
    const { reachable } = useControllerSheet()

    return (
        <View className="gap-4">
            <Working
                detail={
                    secondsRemaining > 0
                        ? `The Controller accepts new Zigbee Devices for ${formatCountdown(secondsRemaining)}.`
                        : 'Opening the Controller to new Zigbee Devices.'
                }
                onCancel={onCancel}
                title="Searching for Devices…"
            />
            {devices.map((device) => (
                <Card className="flex-row items-center gap-3" key={device.id}>
                    <DeviceIconTile kind={deviceIconKind(device)} />
                    <Text className="min-w-0 flex-1 font-medium text-base">
                        {device.name}
                    </Text>
                    <Button
                        accessibilityLabel={`Set up ${device.name}`}
                        disabled={!reachable}
                        onPress={() => onSelect(device)}
                        title="Set up"
                        variant="outline"
                    />
                </Card>
            ))}
        </View>
    )
}

function NameNewDevice({
    device,
    onFinished,
}: {
    device: Device
    onFinished: (name: string) => void
}) {
    return (
        <View className="gap-3">
            <Text className="text-sm leading-relaxed">
                The Device joined your Home. Name it and choose its Room.
            </Text>
            <DeviceNameAndRoom
                device={device}
                onSaved={({ name }) => onFinished(name)}
                saveTitle="Finish"
            />
        </View>
    )
}

function formatCountdown(seconds: number): string {
    const minutes = Math.floor(seconds / 60)
    const rest = seconds % 60
    return `${minutes}:${rest.toString().padStart(2, '0')}`
}
