import {
    type AccessClientPairingState,
    awaitingApprovalDetail,
    failureTitle,
    pairingCopy,
    recoveryKeyCopy,
} from '@nemu/controller'
import { styled } from 'nativewind'
import { useState } from 'react'
import { ActivityIndicator, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import {
    type JoinKind,
    useAccessClientPairing,
    useHomeSession,
} from '~/components/home-session'
import { LinkAttemptList, TypedAddressField } from '~/components/local-address'
import { RestoreHomeScreen } from '~/components/restore-home-screen'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { clientLabel } from '~/lib/client-label'

const StyledSafeAreaView = styled(SafeAreaView)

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
                <ScrollView
                    contentContainerClassName="gap-6"
                    keyboardShouldPersistTaps="handled"
                >
                    <View className="gap-1">
                        <Text className="text-muted-foreground text-sm">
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
                        <Notice
                            description={pairingNotice}
                            title={`This phone has no access to ${homeName}`}
                            tone="warning"
                        />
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
                </ScrollView>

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
                                    ? recoveryKeyCopy.stored
                                    : 'Continue'
                            }
                        />
                    ) : null}
                    {state.phase === 'failed' || state.phase === 'cancelled' ? (
                        <Button onPress={start} size="lg" title="Try again" />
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
            return pairingCopy.waiting
        case 'pairing':
            return 'Pairing…'
        case 'paired':
            return joining === 'claim' ? `${homeName} is your Home` : 'Paired'
        case 'cancelled':
            return pairingCopy.cancelled
        case 'failed':
            return startTitle(joining, homeName)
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
                return <Message>{pairingCopy.setUp('phone', homeName)}</Message>
            }
            if (joining === 'invitation') {
                return (
                    <Message>
                        {`${pairingCopy.invited(homeName)}. ${pairingCopy.join}`}
                    </Message>
                )
            }
            return (
                <Message>{pairingCopy.pairAtHome('phone', homeName)}</Message>
            )
        case 'discovering':
            return <Busy label={pairingCopy.looking(homeName)} />
        case 'pairing':
            return <Busy label={pairingCopy.pairing(homeName)} />
        case 'verifyingController':
            return <Busy label={pairingCopy.checking(homeName)} />
        case 'awaitingApproval':
            return (
                <Busy
                    label={awaitingApprovalDetail({
                        accessClient: 'phone',
                        label: clientLabel(),
                        home: homeName,
                        expiresAt: formatTime(state.expiresAt),
                    })}
                />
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
            return <Message>{pairingCopy.cancelledDetail('phone')}</Message>
        case 'failed':
            return (
                <Notice
                    description={state.message}
                    title={failureTitle.pairThisAccessClient('phone')}
                    tone="destructive"
                />
            )
    }
}

function RecoveryKeyNotice({ recoveryKey }: { recoveryKey: string }) {
    return (
        <Card className="gap-3">
            <Text className="font-medium text-base">
                {recoveryKeyCopy.title}
            </Text>
            <Text
                className="font-mono text-foreground text-lg tracking-wide"
                selectable
            >
                {recoveryKey}
            </Text>
            <Text className="text-muted-foreground text-sm leading-relaxed">
                {recoveryKeyCopy.description}
            </Text>
            <Text className="text-muted-foreground text-sm leading-relaxed">
                {recoveryKeyCopy.storage}
            </Text>
        </Card>
    )
}

function formatTime(iso: string): string {
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return 'in 5 minutes'
    return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function Message({ children }: { children: React.ReactNode }) {
    return (
        <Text
            accessibilityLiveRegion="polite"
            accessibilityRole="text"
            className="shrink text-muted-foreground text-sm leading-relaxed"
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
