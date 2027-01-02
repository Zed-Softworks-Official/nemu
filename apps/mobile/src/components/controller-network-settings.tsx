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
    wifiChangeCopy,
    wifiRolledBackCopy,
} from '@nemu/controller/controller-network'
import { useUpdates } from '@nemu/controller/updates'
import type { NetworkConnection } from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { useRouter, useSegments } from 'expo-router'
import { CircleCheck } from 'lucide-react-native'
import { useEffect, useRef, useState } from 'react'
import { AccessibilityInfo, ActivityIndicator, View } from 'react-native'

import { Confirmation } from '~/components/confirmation'
import {
    joinWifiTitle,
    useControllerNetworkView,
} from '~/components/controller-network'
import { useLastKnownRole } from '~/components/membership-role'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { isConnected } from '~/lib/connection'
import { joinWifiHref } from '~/lib/tab-routes'

export function ControllerNetworkSettings() {
    const { status } = useController()
    const { read } = useUpdates()
    const { network, error, reload } = useControllerNetworkView()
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
                <LoadedNetwork live={live} network={network} />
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
    live,
}: {
    network: AvailableControllerNetwork
    live: boolean
}) {
    const { error, reload, change, rolledBack, dismissRolledBack } =
        useControllerNetworkView()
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
}: {
    savedWifi: AvailableControllerNetwork['savedWifi']
    hasWifi: boolean
    readFailed: boolean
}) {
    const router = useRouter()
    const segments = useSegments()
    const { mode } = useController().status
    const { forget, joinFailure, dismissJoinFailure } =
        useControllerNetworkView()
    const [confirming, setConfirming] = useState(false)
    const [forgetting, setForgetting] = useState(false)
    const [refusal, setRefusal] = useState<string | null>(null)
    const viaRelay = mode === 'relay'
    const disabled = mode !== 'lan' || readFailed
    const forgettable = savedWifi?.canForget ? savedWifi.ssid : null
    const forgetAction = forgetWifiConfirmation(forgettable ?? '').action

    async function forgetSaved() {
        setForgetting(true)
        setRefusal(null)
        try {
            await forget()
        } catch (cause) {
            setRefusal(controllerNetworkRefusalCopy(cause))
        } finally {
            setForgetting(false)
            setConfirming(false)
        }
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
            {confirming && forgettable !== null ? (
                <Confirmation
                    busy={forgetting}
                    copy={forgetWifiConfirmation(forgettable)}
                    disabled={disabled}
                    onCancel={() => setConfirming(false)}
                    onConfirm={() => void forgetSaved()}
                />
            ) : viaRelay ? null : (
                <View className="flex-row flex-wrap gap-2">
                    {hasWifi ? (
                        <Button
                            disabled={disabled}
                            onPress={() => {
                                setRefusal(null)
                                router.push(joinWifiHref(segments))
                            }}
                            title={joinWifiTitle(savedWifi)}
                            variant="outline"
                        />
                    ) : null}
                    {forgettable === null ? null : (
                        <Button
                            accessibilityLabel={`${forgetAction} ${forgettable}`}
                            disabled={disabled}
                            onPress={() => {
                                setRefusal(null)
                                setConfirming(true)
                            }}
                            title={forgetAction}
                            variant="ghost"
                        />
                    )}
                </View>
            )}
            {joinFailure ? (
                <Notice {...joinWifiProblemCopy(joinFailure)}>
                    <Button
                        onPress={dismissJoinFailure}
                        title="Dismiss"
                        variant="outline"
                    />
                </Notice>
            ) : null}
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
