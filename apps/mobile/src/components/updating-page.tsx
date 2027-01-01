import {
    type AttentionDismissalStore,
    createMemoryAttentionDismissalStore,
    type FollowedUpdate,
    useController,
} from '@nemu/controller'
import {
    CONTROLS_PAUSED,
    isShownUpdate,
    type OsUpdateView,
    osUpdateNotice,
    RESTARTING_AFTER_UPDATE,
    RESTARTING_TITLE,
    releaseUpdateTarget,
    releaseUpdateTitle,
    rollbackStuckCopy,
    type ShownUpdate,
    stepMeasured,
    stepPercent,
    stepProgressCopy,
    UPDATE_NOTICE_MS,
    updateFinishedNotice,
    updateStepLabel,
} from '@nemu/controller/update-copy'
import {
    UpdatesProvider,
    useOsUpdatingPage,
    useUpdates,
} from '@nemu/controller/updates'
import type { StepProgress } from '@nemu/protocol'
import { useRouter, useSegments } from 'expo-router'
import { styled } from 'nativewind'
import {
    createContext,
    type ReactNode,
    useContext,
    useEffect,
    useRef,
    useState,
} from 'react'
import { ActivityIndicator, AppState, View } from 'react-native'
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context'

import { InstallAcceptedProvider } from '~/components/install-accepted'
import {
    MembershipRoleProvider,
    useLastKnownRole,
} from '~/components/membership-role'
import { OsFallback } from '~/components/os-fallback'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { isConnected } from '~/lib/connection'
import { openScreenOrTabRootHref, showsUpdates } from '~/lib/tab-routes'

const StyledSafeAreaView = styled(SafeAreaView)

export const FallbackDismissalsContext =
    createContext<AttentionDismissalStore | null>(null)

export function UpdatingGate({ children }: { children: ReactNode }) {
    const provided = useContext(FallbackDismissalsContext)
    const [memory] = useState(createMemoryAttentionDismissalStore)
    return (
        <UpdatesProvider dismissals={provided ?? memory}>
            <MembershipRoleProvider>
                <InstallAcceptedProvider>
                    <AppOrUpdatingPage>{children}</AppOrUpdatingPage>
                </InstallAcceptedProvider>
            </MembershipRoleProvider>
        </UpdatesProvider>
    )
}

function AppOrUpdatingPage({ children }: { children: ReactNode }) {
    const { followedUpdate } = useController()
    const { fallback } = useUpdates()
    const role = useLastKnownRole()
    const updatesOnScreen = showsUpdates(useSegments())
    const osPage = useOsUpdatingPage()
    const release = isShownUpdate(followedUpdate) ? followedUpdate : null
    useRefreshOnReturn()
    useReturnAfterUpdate(release !== null || osPage !== null)
    if (release) return <UpdatingPage update={release} />
    if (osPage) return <OsUpdatingPage {...osPage} />
    const osNotice = osUpdateNotice(followedUpdate, role !== 'member')
    return (
        <View className="flex-1 bg-background">
            {fallback && role === 'owner' && !updatesOnScreen ? (
                <StyledSafeAreaView edges={['top']}>
                    <View className="px-4 pt-2">
                        <OsFallback />
                    </View>
                </StyledSafeAreaView>
            ) : null}
            <SafeAreaProvider>{children}</SafeAreaProvider>
            {followedUpdate.phase === 'finished' ? (
                <UpdateNotice
                    key="release"
                    text={updateFinishedNotice(followedUpdate.result)}
                />
            ) : osNotice ? (
                <UpdateNotice
                    hidden={updatesOnScreen}
                    key={osNotice}
                    text={osNotice}
                />
            ) : null}
        </View>
    )
}

function useRefreshOnReturn() {
    const { status } = useController()
    const { refresh } = useUpdates()
    const live = isConnected(status)
    useEffect(() => {
        if (!live) return
        const subscription = AppState.addEventListener('change', (next) => {
            if (next === 'active') void refresh()
        })
        return () => subscription.remove()
    }, [live, refresh])
}

function useReturnAfterUpdate(shown: boolean) {
    const router = useRouter()
    const segments = useSegments()
    const open = useRef(openScreenOrTabRootHref(segments))
    const returnTo = useRef<ReturnType<typeof openScreenOrTabRootHref> | null>(
        null
    )
    useEffect(() => {
        if (shown) {
            returnTo.current ??= open.current
            return
        }
        if (returnTo.current !== null) {
            const screen = returnTo.current
            returnTo.current = null
            if (screen !== openScreenOrTabRootHref(segments))
                router.replace(screen)
            return
        }
        open.current = openScreenOrTabRootHref(segments)
    }, [shown, segments, router])
}

function UpdatingPage({ update }: { update: ShownUpdate }) {
    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1 justify-center gap-6 p-8">
                <Text
                    accessibilityRole="header"
                    className="font-semibold text-3xl text-foreground"
                >
                    {update.phase === 'rollbackStuck'
                        ? rollbackStuckCopy.title
                        : releaseUpdateTitle[update.kind]}
                </Text>
                <View accessibilityLiveRegion="polite" className="gap-3">
                    <UpdateState update={update} />
                </View>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {CONTROLS_PAUSED}
                </Text>
            </StyledSafeAreaView>
        </View>
    )
}

function OsUpdatingPage({
    view,
    leave,
}: {
    view: OsUpdateView
    leave: (() => void) | null
}) {
    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1 justify-center gap-6 p-8">
                <Text
                    accessibilityRole="header"
                    className="font-semibold text-3xl text-foreground"
                >
                    {view.title}
                </Text>
                <View accessibilityLiveRegion="polite" className="gap-3">
                    <View className="flex-row items-center gap-3">
                        {view.waiting ? (
                            <ActivityIndicator color={colors.primary} />
                        ) : null}
                        <Text className="shrink text-sm">{view.step}</Text>
                    </View>
                    {view.percent === null ? null : (
                        <StepBar
                            progress={{ done: view.percent, total: 100 }}
                        />
                    )}
                    {view.progress ? (
                        <Text className="text-muted-foreground text-sm tabular-nums">
                            {view.progress}
                        </Text>
                    ) : null}
                </View>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {view.detail}
                </Text>
                {leave ? (
                    <View className="flex-row">
                        <Button
                            onPress={leave}
                            title="Keep using Nemu"
                            variant="outline"
                        />
                    </View>
                ) : null}
            </StyledSafeAreaView>
        </View>
    )
}

function UpdateState({ update }: { update: ShownUpdate }) {
    switch (update.phase) {
        case 'updating':
            return <UpdateProgress update={update} />
        case 'restarting':
            return (
                <>
                    <Busy>{RESTARTING_TITLE}</Busy>
                    <Text className="text-muted-foreground text-sm">
                        {RESTARTING_AFTER_UPDATE}
                    </Text>
                </>
            )
        case 'rollbackStuck':
            return (
                <Text className="text-sm leading-relaxed">
                    {rollbackStuckCopy.retrying}
                </Text>
            )
        default: {
            const _exhaustive: never = update
            return _exhaustive
        }
    }
}

function UpdateProgress({
    update,
}: {
    update: Extract<FollowedUpdate, { phase: 'updating' }>
}) {
    const { kind, steps, step, stepProgress, ownerDetails } = update
    const index = steps.indexOf(step) + 1
    const target = ownerDetails?.targetPlatformVersion
    return (
        <>
            {target ? (
                <Text className="text-sm">
                    {releaseUpdateTarget[kind]}{' '}
                    <Text className="font-mono text-sm">{target}</Text>
                </Text>
            ) : null}
            <Busy>
                {`Step ${index} of ${steps.length}: ${updateStepLabel[step]}`}
            </Busy>
            {stepMeasured(stepProgress) ? (
                <>
                    <StepBar progress={stepProgress} />
                    <Text className="text-muted-foreground text-sm tabular-nums">
                        {stepProgressCopy(step, stepProgress)}
                    </Text>
                </>
            ) : null}
        </>
    )
}

function Busy({ children }: { children: string }) {
    return (
        <View className="flex-row items-center gap-3">
            <ActivityIndicator color={colors.primary} />
            <Text className="shrink text-sm">{children}</Text>
        </View>
    )
}

function StepBar({ progress }: { progress: StepProgress }) {
    return (
        <View
            accessibilityLabel="Step progress"
            accessibilityRole="progressbar"
            accessibilityValue={{
                min: 0,
                max: progress.total,
                now: progress.done,
            }}
            accessible
            className="h-2 overflow-hidden rounded-full bg-muted"
        >
            <View
                className="h-full rounded-full bg-primary"
                style={{ width: `${stepPercent(progress)}%` }}
            />
        </View>
    )
}

function UpdateNotice({
    text,
    hidden = false,
}: {
    text: string
    hidden?: boolean
}) {
    const [over, setOver] = useState(false)
    useEffect(() => {
        const timer = setTimeout(() => setOver(true), UPDATE_NOTICE_MS)
        return () => clearTimeout(timer)
    }, [])
    if (over || hidden) return null
    return (
        <View
            className="absolute inset-x-4 bottom-28 flex-row items-center gap-3 rounded-sm border border-border bg-popover px-4 py-3"
            pointerEvents="box-none"
        >
            <Text accessibilityRole="alert" className="min-w-0 flex-1 text-sm">
                {text}
            </Text>
            <Button
                onPress={() => setOver(true)}
                size="sm"
                title="Dismiss"
                variant="outline"
            />
        </View>
    )
}
