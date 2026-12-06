import type { AccessClientPairingState } from '@nemu/controller'
import { styled } from 'nativewind'
import { useState } from 'react'
import { ActivityIndicator, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import {
    type JoinKind,
    useAccessClientPairing,
    useHomeSession,
} from '~/components/home-session'
import { LinkAttemptList, TypedAddressField } from '~/components/local-address'
import { RestoreHomeScreen } from '~/components/restore-home-screen'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { clientLabel } from '~/lib/client-label'

const StyledSafeAreaView = styled(SafeAreaView)

/** Guides an installation that is not paired through Access Client pairing. */
export function PairHomeScreen() {
    const {
        switchHome,
        completePairing,
        pairingNotice,
        joining,
        linkAttempts,
        typedAddress,
        setTypedAddress,
        homeRestore,
    } = useHomeSession()
    const { home, state, pairing } = useAccessClientPairing()
    // Restore a Home instead of claiming this Controller (NEM-464).
    const [restoring, setRestoring] = useState(false)

    if (!home || !pairing) return null
    const homeName = home.name

    if (restoring && homeRestore) {
        return (
            <RestoreHomeScreen
                controllerName={homeName}
                onBack={() => setRestoring(false)}
                restore={homeRestore}
            />
        )
    }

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
                            {title(state, homeName, joining)}
                        </Text>
                    </View>
                    {pairingNotice && state.phase === 'idle' ? (
                        <Text accessibilityRole="alert" className="text-sm">
                            {pairingNotice}
                        </Text>
                    ) : null}
                    <PairingBody
                        homeName={homeName}
                        joining={joining}
                        state={state}
                    />
                    {state.phase === 'failed' &&
                    LINK_FAILURES.has(state.reason) ? (
                        <LinkAttemptList attempts={linkAttempts} />
                    ) : null}
                    {state.phase === 'idle' ||
                    state.phase === 'failed' ||
                    state.phase === 'cancelled' ? (
                        <TypedAddressField
                            address={typedAddress}
                            onChange={setTypedAddress}
                        />
                    ) : null}
                </View>

                <View className="gap-3">
                    {state.phase === 'idle' ? (
                        <Button
                            onPress={start}
                            size="lg"
                            title={startTitle(joining, homeName)}
                        />
                    ) : null}
                    {state.phase === 'idle' &&
                    joining === 'claim' &&
                    homeRestore ? (
                        <Button
                            onPress={() => setRestoring(true)}
                            size="lg"
                            title="Restore a Home instead"
                            variant="outline"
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
                            title={
                                state.recoveryKey
                                    ? 'I’ve stored my Recovery Key'
                                    : 'Continue'
                            }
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

/** Failures where the phone looked for the Controller matters. */
const LINK_FAILURES = new Set<string>([
    'not_on_home_network',
    'controller_id_mismatch',
])

function inFlight(state: AccessClientPairingState): boolean {
    return (
        state.phase === 'discovering' ||
        state.phase === 'verifyingController' ||
        state.phase === 'pairing' ||
        state.phase === 'awaitingApproval'
    )
}

function startTitle(joining: JoinKind | null, homeName: string): string {
    if (joining === 'claim') return `Set up ${homeName}`
    if (joining === 'invitation') return `Join ${homeName}`
    return 'Pair this phone'
}

function title(
    state: AccessClientPairingState,
    homeName: string,
    joining: JoinKind | null
): string {
    switch (state.phase) {
        case 'idle':
            return startTitle(joining, homeName)
        case 'discovering':
            return `Looking for ${homeName}`
        case 'verifyingController':
            return `Checking ${homeName}`
        case 'awaitingApproval':
            return 'Waiting for approval'
        case 'pairing':
            return 'Pairing…'
        case 'paired':
            return joining === 'claim' ? `${homeName} is your Home` : 'Paired'
        case 'cancelled':
            return 'Pairing cancelled'
        case 'failed':
            return 'Pairing failed'
    }
}

function PairingBody({
    state,
    homeName,
    joining,
}: {
    state: AccessClientPairingState
    homeName: string
    joining: JoinKind | null
}) {
    switch (state.phase) {
        case 'idle':
            if (joining === 'claim') {
                return (
                    <Message>
                        You become the first Owner of {homeName}. Stay on this
                        Wi-Fi network while this phone sets it up. Only one
                        account can claim a new Controller.
                    </Message>
                )
            }
            if (joining === 'invitation') {
                return (
                    <Message>
                        You’re invited to {homeName}. Join it here, on the
                        Home’s Wi-Fi network. Your invitation is all it needs.
                    </Message>
                )
            }
            return (
                <Message>
                    This phone needs its own access to {homeName}. Pair it at
                    home, on the Home network. Someone in {homeName} approves it
                    with one tap.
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
                <View className="gap-3">
                    <Busy
                        label={`Open Nemu on another phone or browser you use with ${homeName}, or ask an Owner, and approve “${clientLabel()}”.`}
                    />
                    <Message>
                        This phone carries on by itself once it is approved. The
                        request expires at {formatTime(state.expiresAt)}.
                    </Message>
                </View>
            )
        case 'paired':
            return (
                <View className="gap-4">
                    <Message>
                        {joining === 'claim'
                            ? `You are the Owner of ${homeName}. This phone can now control it, at home and away.`
                            : `This phone can now control ${homeName}, at home and away.`}
                    </Message>
                    {state.recoveryKey ? (
                        <RecoveryKeyNotice recoveryKey={state.recoveryKey} />
                    ) : null}
                </View>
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

/**
 * The Home's Recovery Key, shown once after a First-Owner claim (ADR-0012).
 * The phone never keeps it, and the Controller never sends it again.
 */
function RecoveryKeyNotice({ recoveryKey }: { recoveryKey: string }) {
    return (
        <View className="gap-2 rounded-sm border border-border p-4">
            <Text className="font-medium text-foreground">
                Your Recovery Key
            </Text>
            <Text
                className="font-mono text-foreground text-lg tracking-wide"
                selectable
            >
                {recoveryKey}
            </Text>
            <Text className="text-muted-foreground text-sm leading-relaxed">
                If you lose every device paired with this Home, this key lets
                you pair a new one as its Owner from the Home network, and it
                unlocks your Home’s backups. Write it down now: Nemu shows it
                only this once and can’t show it again.
            </Text>
            <Text className="text-muted-foreground text-sm leading-relaxed">
                Store it apart from your backups and your devices, so one loss
                can’t take both.
            </Text>
        </View>
    )
}

function formatTime(iso: string): string {
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return 'in 5 minutes'
    return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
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
