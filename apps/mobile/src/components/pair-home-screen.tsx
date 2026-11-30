import type { AccessClientPairingState } from '@nemu/controller'
import { styled } from 'nativewind'
import { ActivityIndicator, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import {
    useAccessClientPairing,
    useHomeSession,
} from '~/components/home-session'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

const StyledSafeAreaView = styled(SafeAreaView)

/** Guides an installation that is not paired through Access Client pairing. */
export function PairHomeScreen() {
    const { switchHome, completePairing, pairingNotice } = useHomeSession()
    const { home, state, pairing } = useAccessClientPairing()

    if (!home || !pairing) return null
    const homeName = home.name

    const start = () => {
        void pairing.start()
    }

    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1 justify-between gap-6 p-8">
                <View className="gap-6">
                    <View className="gap-1.5">
                        <Text className="font-medium text-primary text-sm uppercase tracking-[0.18em]">
                            {homeName}
                        </Text>
                        <Text
                            accessibilityRole="header"
                            className="font-semibold text-3xl text-foreground"
                        >
                            {title(state, homeName)}
                        </Text>
                    </View>
                    {pairingNotice && state.phase === 'idle' ? (
                        <Text accessibilityRole="alert" className="text-sm">
                            {pairingNotice}
                        </Text>
                    ) : null}
                    <PairingBody homeName={homeName} state={state} />
                </View>

                <View className="gap-3">
                    {state.phase === 'idle' ? (
                        <Button
                            onPress={start}
                            size="lg"
                            title="Pair this phone"
                        />
                    ) : null}
                    {inFlight(state) ? (
                        <Button
                            onPress={() => pairing.cancel()}
                            size="lg"
                            title="Cancel"
                            variant="ghost"
                        />
                    ) : null}
                    {state.phase === 'paired' ? (
                        <Button
                            onPress={completePairing}
                            size="lg"
                            title="Continue"
                        />
                    ) : null}
                    {state.phase === 'failed' || state.phase === 'cancelled' ? (
                        <Button
                            onPress={start}
                            size="lg"
                            title={
                                state.phase === 'failed'
                                    ? 'Try again'
                                    : 'Start again'
                            }
                        />
                    ) : null}
                    {state.phase !== 'paired' && !inFlight(state) ? (
                        <Button
                            onPress={switchHome}
                            size="lg"
                            title="Choose a different Home"
                            variant="ghost"
                        />
                    ) : null}
                </View>
            </StyledSafeAreaView>
        </View>
    )
}

function inFlight(state: AccessClientPairingState): boolean {
    return (
        state.phase === 'discovering' ||
        state.phase === 'verifyingController' ||
        state.phase === 'pairing' ||
        state.phase === 'awaitingApproval'
    )
}

function title(state: AccessClientPairingState, homeName: string): string {
    switch (state.phase) {
        case 'idle':
            return 'Pair this phone'
        case 'discovering':
            return `Looking for ${homeName}`
        case 'verifyingController':
            return `Checking ${homeName}`
        case 'awaitingApproval':
            return 'Waiting for approval'
        case 'pairing':
            return 'Pairing…'
        case 'paired':
            return 'Paired'
        case 'cancelled':
            return 'Pairing cancelled'
        case 'failed':
            return 'Pairing failed'
    }
}

function PairingBody({
    state,
    homeName,
}: {
    state: AccessClientPairingState
    homeName: string
}) {
    switch (state.phase) {
        case 'idle':
            return (
                <Message>
                    This phone needs its own access to {homeName}. Pair it at
                    home, on the Home network. Accepting an invitation works the
                    same way.
                </Message>
            )
        case 'discovering':
            return <Busy label={`Looking for ${homeName} on this network…`} />
        case 'pairing':
            return <Busy label={`Pairing with ${homeName}…`} />
        case 'verifyingController':
            return (
                <Busy
                    label={`Checking that ${state.controllerName} is ${homeName}…`}
                />
            )
        case 'awaitingApproval':
            return (
                <Busy
                    label={`Approve this phone from another device that controls ${homeName}.`}
                />
            )
        case 'paired':
            return (
                <Message>
                    This phone can now control {homeName}, at home and away.
                </Message>
            )
        case 'cancelled':
            return (
                <Message>
                    Nothing was saved on this phone. You can start again when
                    you are ready.
                </Message>
            )
        case 'failed':
            return <Message role="alert">{state.message}</Message>
    }
}

function Message({
    children,
    role,
}: {
    children: React.ReactNode
    role?: 'alert'
}) {
    return (
        <Text
            accessibilityLiveRegion={role ? 'assertive' : 'polite'}
            accessibilityRole={role ?? 'text'}
            className="text-base text-muted-foreground leading-relaxed"
        >
            {children}
        </Text>
    )
}

function Busy({ label }: { label: string }) {
    return (
        <View className="flex-row items-center gap-3">
            <ActivityIndicator color={colors.primary} />
            <Message>{label}</Message>
        </View>
    )
}
