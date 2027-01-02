import { ChevronRight, Server } from 'lucide-react-native'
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
import { Card } from '~/components/ui/card'
import { Empty } from '~/components/ui/empty'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

const StyledSafeAreaView = styled(SafeAreaView)

type Search = { phase: 'searching' } | ({ phase: 'found' } & FoundControllers)

type RegisteredController = Extract<LanController, { kind: 'registered' }>

const CONNECTING_POLL_MS = 3_000

const NOT_CLAIMABLE =
    'Already set up, or its Claim window has closed. If nobody has set it up, unplug it, wait ten seconds, plug it in again, then look again.'

export function ClaimControllerScreen(props: { onBack: () => void }) {
    const { findControllers, joinHome } = useHomeSession()
    const [search, setSearch] = useState<Search>({ phase: 'searching' })
    const [round, setRound] = useState(0)
    const [typed, setTyped] = useState<string | null>(null)

    useEffect(() => {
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
                <ScrollView
                    className="flex-1"
                    contentContainerClassName="gap-6"
                    keyboardShouldPersistTaps="handled"
                >
                    <View className="gap-1">
                        <Text
                            accessibilityRole="header"
                            className="font-semibold text-3xl text-foreground"
                        >
                            Set up a new Controller
                        </Text>
                        <Text className="text-muted-foreground text-sm leading-relaxed">
                            Connect this phone to the Home network your new
                            Controller is on. Its name is the one you gave it
                            when you installed Nemu.
                        </Text>
                    </View>
                    <Results claim={claim} search={search} />
                    <TypedAddressField address={typed} onChange={changeTyped} />
                </ScrollView>
                <View className="gap-3">
                    {search.phase === 'found' ? (
                        <Button
                            onPress={searchAgain}
                            size="lg"
                            title="Look again"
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
                <Text className="text-muted-foreground text-sm">
                    Looking for Controllers on the Home network…
                </Text>
            </View>
        )
    }
    if (search.controllers.length === 0) {
        return (
            <View accessibilityLiveRegion="polite">
                <Empty
                    description="Check that the Controller has finished installing and that this phone is on the Home network, then look again."
                    icon={Server}
                    title="No Controllers found"
                >
                    <LinkAttemptList attempts={search.unanswered} />
                </Empty>
            </View>
        )
    }
    return (
        <View className="gap-3">
            {search.controllers.length > 1 ? (
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    More than one Controller answered. Choose yours by name.
                </Text>
            ) : null}
            {search.controllers.map((controller) =>
                controller.kind === 'connecting' ? (
                    <Card
                        className="flex-row items-center justify-between gap-4"
                        key={controller.host}
                    >
                        <View className="min-w-0 flex-1 gap-1">
                            <Text
                                className="font-medium text-base text-foreground"
                                numberOfLines={1}
                            >
                                {controller.name}
                            </Text>
                            <Text
                                accessibilityLiveRegion="polite"
                                className="text-muted-foreground text-sm"
                            >
                                Still connecting to Nemu’s servers…
                            </Text>
                        </View>
                        <ActivityIndicator color={colors.primary} />
                    </Card>
                ) : (
                    <Pressable
                        accessibilityHint="Sets up this Controller as your Home"
                        accessibilityLabel={
                            controller.claimable
                                ? controller.name
                                : `${controller.name}. ${NOT_CLAIMABLE}`
                        }
                        accessibilityRole="button"
                        className="flex-row items-center justify-between gap-4 rounded-sm border border-border bg-card p-4 active:bg-muted"
                        key={controller.controllerId}
                        onPress={() => claim(controller)}
                    >
                        <View className="min-w-0 flex-1 gap-1">
                            <Text
                                className="font-medium text-base text-foreground"
                                numberOfLines={1}
                            >
                                {controller.name}
                            </Text>
                            <Text className="text-muted-foreground text-sm">
                                {controller.claimable
                                    ? 'Ready to set up'
                                    : NOT_CLAIMABLE}
                            </Text>
                        </View>
                        <ChevronRight
                            color={colors.mutedForeground}
                            size={16}
                        />
                    </Pressable>
                )
            )}
        </View>
    )
}
