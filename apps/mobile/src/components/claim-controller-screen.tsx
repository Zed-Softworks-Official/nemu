import { ChevronRight } from 'lucide-react-native'
import { styled } from 'nativewind'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import {
    type FoundControllers,
    type LanController,
    useHomeSession,
} from '~/components/home-session'
import { LinkAttemptList, TypedAddressField } from '~/components/local-address'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

const StyledSafeAreaView = styled(SafeAreaView)

type Search = { phase: 'searching' } | ({ phase: 'found' } & FoundControllers)

type RegisteredController = Extract<LanController, { kind: 'registered' }>

/** How soon to look again while a Controller is still connecting. */
const CONNECTING_POLL_MS = 3_000

/**
 * First-Owner claim (ADR-0039): lists every Controller that answers on
 * this network by name, and the person picks the one to set up. The
 * Controller decides whether the claim is allowed.
 */
export function ClaimControllerScreen(props: { onBack: () => void }) {
    const { findControllers, joinHome } = useHomeSession()
    const [search, setSearch] = useState<Search>({ phase: 'searching' })
    const [round, setRound] = useState(0)
    // Typed for a network that blocks mDNS; it goes with the Controller
    // claimed there.
    const [typed, setTyped] = useState<string | null>(null)

    useEffect(() => {
        // A late answer from an earlier round is dropped. A round keeps the
        // Controllers already found on screen until its own answer arrives.
        void round
        const abort = new AbortController()
        let poll: ReturnType<typeof setTimeout> | undefined
        findControllers(abort.signal, typed).then(
            (found) => {
                if (abort.signal.aborted) return
                setSearch({ phase: 'found', ...found })
                if (found.controllers.some((c) => c.kind === 'connecting')) {
                    poll = setTimeout(
                        () => setRound((n) => n + 1),
                        CONNECTING_POLL_MS
                    )
                }
            },
            () => {
                if (!abort.signal.aborted) {
                    setSearch({
                        phase: 'found',
                        controllers: [],
                        unanswered: [],
                    })
                }
            }
        )
        return () => {
            abort.abort()
            clearTimeout(poll)
        }
    }, [findControllers, round, typed])

    const searchAgain = useCallback(() => {
        setSearch({ phase: 'searching' })
        setRound((n) => n + 1)
    }, [])

    const changeTyped = useCallback((address: string | null) => {
        setSearch({ phase: 'searching' })
        setTyped(address)
    }, [])

    const claim = (controller: RegisteredController) =>
        joinHome(
            {
                controllerId: controller.controllerId,
                name: controller.name,
                ...(controller.typed ? { address: controller.host } : {}),
            },
            'claim'
        )

    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1 justify-between gap-6 p-8">
                <View className="flex-1 gap-6">
                    <View className="gap-1.5">
                        <Text
                            accessibilityRole="header"
                            className="font-semibold text-3xl text-foreground"
                        >
                            Set up a new Controller
                        </Text>
                        <Text className="text-muted-foreground text-sm leading-relaxed">
                            Join the Wi-Fi network your new Controller is on.
                            Its name is the one you gave it when you installed
                            Nemu.
                        </Text>
                    </View>
                    <Results claim={claim} search={search} />
                    <TypedAddressField address={typed} onChange={changeTyped} />
                </View>
                <View className="gap-3">
                    {search.phase === 'found' ? (
                        <Button
                            onPress={searchAgain}
                            size="lg"
                            title="Search again"
                            variant="outline"
                        />
                    ) : null}
                    <Button
                        onPress={props.onBack}
                        size="lg"
                        title="Back"
                        variant="ghost"
                    />
                </View>
            </StyledSafeAreaView>
        </View>
    )
}

function Results({
    search,
    claim,
}: {
    search: Search
    claim: (controller: RegisteredController) => void
}) {
    if (search.phase === 'searching') {
        return (
            <View className="flex-row items-center gap-3">
                <ActivityIndicator color={colors.primary} />
                <Text className="text-base text-muted-foreground">
                    Looking for Controllers on this network…
                </Text>
            </View>
        )
    }
    if (search.controllers.length === 0) {
        return (
            <View className="gap-2 rounded-sm border border-border p-4">
                <Text className="font-medium text-foreground">
                    No Controllers found
                </Text>
                <Text
                    accessibilityLiveRegion="polite"
                    className="text-muted-foreground text-sm leading-relaxed"
                >
                    Check that the Controller has finished installing and that
                    this phone is on the same Wi-Fi network, then search again.
                </Text>
                <LinkAttemptList attempts={search.unanswered} />
            </View>
        )
    }
    return (
        <ScrollView contentContainerClassName="gap-3">
            {search.controllers.length > 1 ? (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    More than one Controller answered. Choose yours by name.
                </Text>
            ) : null}
            {search.controllers.map((controller) =>
                controller.kind === 'connecting' ? (
                    <View
                        className="flex-row items-center justify-between gap-4 rounded-sm border border-border p-4"
                        key={controller.host}
                    >
                        <View className="min-w-0 flex-1 gap-0.5">
                            <Text
                                className="font-medium text-foreground text-lg"
                                numberOfLines={1}
                            >
                                {controller.name}
                            </Text>
                            <Text
                                accessibilityLiveRegion="polite"
                                className="text-muted-foreground text-sm"
                            >
                                Still connecting to Nemu cloud…
                            </Text>
                        </View>
                        <ActivityIndicator color={colors.primary} />
                    </View>
                ) : (
                    <Pressable
                        accessibilityHint="Sets up this Controller as your Home"
                        accessibilityLabel={controller.name}
                        accessibilityRole="button"
                        className="flex-row items-center justify-between gap-4 rounded-sm border border-border p-4 active:bg-muted"
                        key={controller.controllerId}
                        onPress={() => claim(controller)}
                    >
                        <View className="min-w-0 flex-1 gap-0.5">
                            <Text
                                className="font-medium text-foreground text-lg"
                                numberOfLines={1}
                            >
                                {controller.name}
                            </Text>
                            <Text className="text-muted-foreground text-sm">
                                {controller.claimable
                                    ? 'Ready to set up'
                                    : 'Already set up, or its Claim window has closed'}
                            </Text>
                        </View>
                        <ChevronRight
                            color={colors.mutedForeground}
                            size={20}
                        />
                    </Pressable>
                )
            )}
        </ScrollView>
    )
}
