import { STALE_VALUES, useController } from '@nemu/controller'
import {
    controllerNetworkCopy,
    controllerNetworkRefusalCopy,
    joinWifiProblemCopy,
    useControllerWifiScan,
} from '@nemu/controller/controller-network'
import type { ControllerWifiNetwork } from '@nemu/protocol'
import { RefreshCw, SearchX } from 'lucide-react-native'
import { useEffect, useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import {
    joinWifiTitle,
    useControllerNetworkView,
} from '~/components/controller-network'
import { ControllerSheet } from '~/components/controller-sheet'
import { Field } from '~/components/field'
import { useLastKnownRole } from '~/components/membership-role'
import { NativePicker } from '~/components/native-picker'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { isConnected } from '~/lib/connection'

export function JoinWifiSheet({ onClose }: { onClose: () => void }) {
    const { status } = useController()
    const { network, error, reload, change } = useControllerNetworkView()
    const role = useLastKnownRole()
    const live = isConnected(status)
    const [joined, setJoined] = useState(false)
    const finished = joined || change !== null || network?.available === false

    useEffect(() => {
        if (finished) onClose()
    }, [finished, onClose])

    const loaded = network !== null && role !== null
    const savedWifi = network?.available ? network.savedWifi : null
    return (
        <ControllerSheet
            detail={
                role === 'owner'
                    ? controllerNetworkCopy.joinDetail('phone')
                    : undefined
            }
            missing={loaded ? undefined : controllerNetworkCopy.connections}
            onClose={onClose}
            title={joinWifiTitle(savedWifi)}
        >
            {role === 'member' ? (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {controllerNetworkCopy.ownersOnly}
                </Text>
            ) : loaded && network.available ? (
                <JoinForm onJoined={() => setJoined(true)} />
            ) : !live ? null : error ? (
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
        </ControllerSheet>
    )
}

function JoinForm({ onJoined }: { onJoined: () => void }) {
    const { status } = useController()
    const { mode } = status
    const {
        join,
        joining,
        joinFailure,
        error: readError,
        reload,
    } = useControllerNetworkView()
    const { networks, scanning, error, scan } = useControllerWifiScan()
    const [picked, setPicked] = useState<string | null>(null)
    const [typed, setTyped] = useState({ ssid: '', password: '' })
    const disabled = mode !== 'lan' || readError !== null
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
        if (await sent) onJoined()
    }

    return (
        <View className="gap-3">
            {mode === 'relay' ? (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {controllerNetworkCopy.needsHomeNetwork}
                </Text>
            ) : null}
            {readError !== null && isConnected(status) ? (
                <Notice
                    description={`${STALE_VALUES} ${controllerNetworkRefusalCopy(readError)}`}
                    title={controllerNetworkCopy.refreshFailed}
                    tone="destructive"
                >
                    <RetryButton onRetry={reload} />
                </Notice>
            ) : null}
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
            {joinFailure ? (
                <Notice {...joinWifiProblemCopy(joinFailure)} />
            ) : null}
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
            </View>
        </View>
    )
}

const NOT_CHOSEN = { value: '', label: controllerNetworkCopy.chooseNetwork }

function networkOption({ ssid, signal }: ControllerWifiNetwork) {
    return {
        value: ssid,
        label: `${ssid} · ${controllerNetworkCopy.signal(signal)}`,
    }
}
