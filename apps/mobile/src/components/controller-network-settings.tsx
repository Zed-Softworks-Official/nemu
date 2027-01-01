import {
    STALE_VALUES,
    unreachableDetail,
    useController,
} from '@nemu/controller'
import {
    type AvailableControllerNetwork,
    type ControllerNetworkView,
    canUnplugEthernet,
    controllerNetworkCopy,
    controllerNetworkRefusalCopy,
    forgetWifiConfirmation,
    joinedWifiCopy,
    joinWifiProblemCopy,
    useControllerNetwork,
    useControllerWifiScan,
    wifiChangeCopy,
    wifiRolledBackCopy,
} from '@nemu/controller/controller-network'
import { useUpdates } from '@nemu/controller/updates'
import type { ControllerWifiNetwork, NetworkConnection } from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { useIsFocused } from 'expo-router'
import { CircleCheck, RefreshCw, SearchX } from 'lucide-react-native'
import { useEffect, useRef, useState } from 'react'
import { AccessibilityInfo, ActivityIndicator, View } from 'react-native'

import { Confirmation } from '~/components/confirmation'
import { Field } from '~/components/field'
import { useLastKnownRole } from '~/components/membership-role'
import { NativePicker } from '~/components/native-picker'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { isConnected } from '~/lib/connection'

export function ControllerNetworkSettings() {
    const { status } = useController()
    const { read } = useUpdates()
    const view = useControllerNetwork({ onScreen: useIsFocused() })
    const { network, error, reload } = view
    const live = isConnected(status)
    if (network?.available === false) return null
    const supportAccess =
        'installed' in read && read.installed.os?.supportAccess === true

    return (
        <View className="gap-4">
            <Text accessibilityRole="header" className="font-medium text-lg">
                {controllerNetworkCopy.title}
            </Text>
            {supportAccess ? (
                <Notice
                    description={controllerNetworkCopy.supportAccessDetail}
                    title={controllerNetworkCopy.supportAccessOn}
                    tone="warning"
                />
            ) : null}
            {network?.available ? (
                <LoadedNetwork live={live} network={network} view={view} />
            ) : !live ? (
                <Text className="text-muted-foreground text-sm">
                    {unreachableDetail.nothingLoaded(
                        controllerNetworkCopy.connections
                    )}
                </Text>
            ) : error ? (
                <Empty
                    description={controllerNetworkRefusalCopy(error)}
                    failed
                    title={controllerNetworkCopy.loadFailed}
                >
                    <RetryButton onRetry={reload} />
                </Empty>
            ) : (
                <ActivityIndicator
                    accessibilityLabel={controllerNetworkCopy.title}
                    color={colors.primary}
                />
            )}
        </View>
    )
}

function LoadedNetwork({
    network,
    view,
    live,
}: {
    network: AvailableControllerNetwork
    view: ControllerNetworkView
    live: boolean
}) {
    const { error, reload, change, rolledBack, dismissRolledBack } = view
    const role = useLastKnownRole()
    const { connections, savedWifi } = network
    const wifi = connections.find(
        (connection) => connection.kind === 'wifi' && connection.connected
    )
    const joinedSsid = wifi?.kind === 'wifi' ? wifi.ssid : null
    const refreshFailed = live && error !== null && !change
    const current = live && !refreshFailed && !change?.silent
    useSpokenProgress(network, change)

    return (
        <>
            {refreshFailed ? (
                <Notice
                    description={`${STALE_VALUES} ${controllerNetworkRefusalCopy(error)}`}
                    title={controllerNetworkCopy.refreshFailed}
                    tone="destructive"
                >
                    <RetryButton onRetry={reload} />
                </Notice>
            ) : null}
            <View className="gap-4">
                {connections.map((connection) => (
                    <ConnectionRow
                        connection={connection}
                        current={current}
                        key={connection.interface}
                    />
                ))}
            </View>
            {savedWifi && savedWifi.ssid !== joinedSsid && !change ? (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {controllerNetworkCopy.savedNotConnected(savedWifi.ssid)}
                </Text>
            ) : null}
            {change ? (
                <Notice
                    accessibilityLiveRegion="none"
                    busy
                    {...wifiChangeCopy(change)}
                />
            ) : null}
            {rolledBack ? (
                <Notice {...wifiRolledBackCopy(rolledBack)} tone="destructive">
                    <Button
                        onPress={dismissRolledBack}
                        title="Dismiss"
                        variant="outline"
                    />
                </Notice>
            ) : null}
            {current && joinedSsid && canUnplugEthernet(network) ? (
                <Notice
                    accessibilityLiveRegion="none"
                    icon={CircleCheck}
                    {...joinedWifiCopy(joinedSsid)}
                />
            ) : null}
            {role === 'member' ? (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {controllerNetworkCopy.ownersOnly}
                </Text>
            ) : role === 'owner' && !change ? (
                <ChangeWifi
                    hasWifi={connections.some(({ kind }) => kind === 'wifi')}
                    readFailed={refreshFailed}
                    savedWifi={savedWifi}
                    view={view}
                />
            ) : null}
        </>
    )
}

function useSpokenProgress(
    { lastChange }: AvailableControllerNetwork,
    change: ControllerNetworkView['change']
) {
    const progress = change ? wifiChangeCopy(change) : null
    const step =
        change && progress
            ? `${change.id} ${progress.description.replace(/\d+/g, '')}`
            : null
    const said = progress
        ? `${progress.title} ${progress.description}`
        : lastChange?.outcome === 'joined'
          ? joinedWifiCopy(lastChange.ssid).title
          : null
    const latest = useRef(said)
    latest.current = said
    const spokenStep = useRef(step)
    useEffect(() => {
        if (step === spokenStep.current) return
        spokenStep.current = step
        if (latest.current) {
            AccessibilityInfo.announceForAccessibility(latest.current)
        }
    }, [step])
}

function ConnectionRow({
    connection,
    current,
}: {
    connection: NetworkConnection
    current: boolean
}) {
    const { kind, connected, addresses } = connection
    const detail =
        connection.kind === 'wifi' && connected
            ? [
                  connection.ssid,
                  connection.signal === null
                      ? null
                      : controllerNetworkCopy.signal(connection.signal),
              ].filter(Boolean)
            : []
    return (
        <View accessible className="gap-1">
            <View className="flex-row items-center justify-between gap-4">
                <Text
                    className={cn(
                        'font-medium text-base',
                        !current && 'text-muted-foreground'
                    )}
                >
                    {controllerNetworkCopy[kind]}
                </Text>
                <Text
                    className={cn(
                        'text-sm',
                        connected && current
                            ? 'text-primary'
                            : 'text-muted-foreground'
                    )}
                >
                    {connected
                        ? controllerNetworkCopy.connected
                        : controllerNetworkCopy.notConnected}
                </Text>
            </View>
            {detail.length > 0 ? (
                <Text
                    className={cn(
                        'text-sm tabular-nums',
                        !current && 'text-muted-foreground'
                    )}
                >
                    {detail.join(' · ')}
                </Text>
            ) : null}
            {connected ? (
                <Text className="text-muted-foreground text-sm tabular-nums">
                    {addresses.length > 0
                        ? addresses.join(' · ')
                        : controllerNetworkCopy.noAddress}
                </Text>
            ) : null}
        </View>
    )
}

function ChangeWifi({
    savedWifi,
    hasWifi,
    readFailed,
    view,
}: {
    savedWifi: AvailableControllerNetwork['savedWifi']
    hasWifi: boolean
    readFailed: boolean
    view: ControllerNetworkView
}) {
    const { mode } = useController().status
    const [open, setOpen] = useState<'join' | 'forget' | null>(null)
    const [forgetting, setForgetting] = useState(false)
    const [refusal, setRefusal] = useState<string | null>(null)
    const viaRelay = mode === 'relay'
    const disabled = mode !== 'lan' || readFailed
    const forgettable = savedWifi?.canForget ? savedWifi.ssid : null
    const forgetAction = forgetWifiConfirmation(forgettable ?? '').action
    const joinTitle = savedWifi
        ? controllerNetworkCopy.change
        : controllerNetworkCopy.join

    async function forget() {
        setForgetting(true)
        setRefusal(null)
        try {
            await view.forget()
        } catch (cause) {
            setRefusal(controllerNetworkRefusalCopy(cause))
        } finally {
            setForgetting(false)
            setOpen(null)
        }
    }

    function show(next: 'join' | 'forget') {
        setRefusal(null)
        setOpen(next)
    }

    return (
        <>
            {viaRelay ? (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {controllerNetworkCopy.needsHomeNetwork}
                </Text>
            ) : savedWifi && !savedWifi.canForget ? (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {controllerNetworkCopy.onlyConnection}
                </Text>
            ) : null}
            {open === 'join' ? (
                <JoinForm
                    disabled={disabled}
                    join={view.join}
                    onClose={() => setOpen(null)}
                    title={joinTitle}
                />
            ) : open === 'forget' && forgettable !== null ? (
                <Confirmation
                    busy={forgetting}
                    copy={forgetWifiConfirmation(forgettable)}
                    disabled={disabled}
                    onCancel={() => setOpen(null)}
                    onConfirm={() => void forget()}
                />
            ) : viaRelay ? null : (
                <View className="flex-row flex-wrap gap-2">
                    {hasWifi ? (
                        <Button
                            disabled={disabled}
                            onPress={() => show('join')}
                            title={joinTitle}
                            variant="outline"
                        />
                    ) : null}
                    {forgettable === null ? null : (
                        <Button
                            accessibilityLabel={`${forgetAction} ${forgettable}`}
                            disabled={disabled}
                            onPress={() => show('forget')}
                            title={forgetAction}
                            variant="ghost"
                        />
                    )}
                </View>
            )}
            {refusal ? (
                <Notice
                    description={refusal}
                    title={controllerNetworkCopy.forgetFailed}
                    tone="destructive"
                />
            ) : null}
        </>
    )
}

function JoinForm({
    title,
    disabled,
    join,
    onClose,
}: {
    title: string
    disabled: boolean
    join: ControllerNetworkView['join']
    onClose: () => void
}) {
    const { networks, scanning, error, scan } = useControllerWifiScan()
    const [picked, setPicked] = useState<string | null>(null)
    const [typed, setTyped] = useState({ ssid: '', password: '' })
    const [joining, setJoining] = useState(false)
    const [failure, setFailure] = useState<unknown>(null)
    const found = networks !== null && networks.length > 0
    const chosen = networks?.find(({ ssid }) => ssid === picked) ?? null
    const password = typed.ssid === chosen?.ssid ? typed.password : ''
    const ready =
        !disabled &&
        !joining &&
        chosen !== null &&
        (!chosen.needsPassword || password !== '')

    async function submit() {
        if (!ready) return
        const { ssid, needsPassword } = chosen
        const sent = join(needsPassword ? { ssid, password } : { ssid })
        setPicked(ssid)
        setTyped({ ssid: '', password: '' })
        setJoining(true)
        setFailure(null)
        try {
            await sent
            onClose()
        } catch (cause) {
            setFailure(cause ?? new Error('Join failed'))
        } finally {
            setJoining(false)
        }
    }

    return (
        <Card className="gap-3">
            <View className="gap-1">
                <Text
                    accessibilityRole="header"
                    className="font-medium text-base"
                >
                    {title}
                </Text>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {controllerNetworkCopy.joinDetail('phone')}
                </Text>
            </View>
            {error ? (
                <Notice
                    description={controllerNetworkRefusalCopy(error)}
                    title={controllerNetworkCopy.scanFailed}
                    tone="destructive"
                >
                    <RetryButton disabled={disabled} onRetry={scan} />
                </Notice>
            ) : null}
            {found ? (
                <>
                    <NativePicker
                        disabled={disabled || joining}
                        label={controllerNetworkCopy.network}
                        onChange={setPicked}
                        options={[
                            ...(chosen ? [] : [NOT_CHOSEN]),
                            ...networks.map(networkOption),
                        ]}
                        selected={chosen?.ssid ?? NOT_CHOSEN.value}
                    />
                    {chosen?.needsPassword ? (
                        <Field
                            autoCapitalize="none"
                            autoComplete="off"
                            autoCorrect={false}
                            editable={!joining}
                            importantForAutofill="no"
                            label={controllerNetworkCopy.password}
                            onChangeText={(text) =>
                                setTyped({ ssid: chosen.ssid, password: text })
                            }
                            onSubmitEditing={() => void submit()}
                            returnKeyType="go"
                            secureTextEntry
                            spellCheck={false}
                            textContentType="oneTimeCode"
                            value={password}
                        />
                    ) : null}
                </>
            ) : scanning ? (
                <View className="flex-row items-center gap-3">
                    <ActivityIndicator color={colors.primary} />
                    <Text className="text-muted-foreground text-sm">
                        {controllerNetworkCopy.scanning}
                    </Text>
                </View>
            ) : error ? null : (
                <Empty
                    description={controllerNetworkCopy.noneFoundDetail}
                    icon={SearchX}
                    title={controllerNetworkCopy.noneFound}
                />
            )}
            {failure ? <Notice {...joinWifiProblemCopy(failure)} /> : null}
            <View className="flex-row flex-wrap gap-2">
                {found ? (
                    <Button
                        busy={joining}
                        disabled={!ready}
                        onPress={() => void submit()}
                        title={
                            joining
                                ? controllerNetworkCopy.joinBusy
                                : controllerNetworkCopy.joinAction
                        }
                    />
                ) : null}
                {networks && !error ? (
                    <Button
                        busy={scanning}
                        disabled={disabled || scanning || joining}
                        icon={RefreshCw}
                        onPress={scan}
                        title={controllerNetworkCopy.scanAgain}
                        variant="outline"
                    />
                ) : null}
                <Button
                    disabled={joining}
                    onPress={onClose}
                    title="Cancel"
                    variant="ghost"
                />
            </View>
        </Card>
    )
}

const NOT_CHOSEN = { value: '', label: controllerNetworkCopy.chooseNetwork }

function networkOption({ ssid, signal }: ControllerWifiNetwork) {
    return {
        value: ssid,
        label: `${ssid} · ${controllerNetworkCopy.signal(signal)}`,
    }
}
