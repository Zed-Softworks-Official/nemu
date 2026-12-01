import { type FollowedUpdate, useController } from '@nemu/controller'
import {
    isShownUpdate,
    type ShownUpdate,
    stepMeasured,
    stepPercent,
    stepProgressCopy,
    updateFinishedNotice,
    updateStepLabel,
} from '@nemu/controller/update-copy'
import type { StepProgress, UpdateResult } from '@nemu/protocol'
import { useRouter, useSegments } from 'expo-router'
import { styled } from 'nativewind'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { useHomeSession } from '~/components/home-session'
import { Text } from '~/components/ui/text'
import { isConnected } from '~/lib/connection'
import { openScreenOrTabRootHref } from '~/lib/tab-routes'

const StyledSafeAreaView = styled(SafeAreaView)

const UPDATE_NOTICE_MS = 8_000

/**
 * Replaces the app rather than covering it: a native `formSheet` stays above
 * any overlay, so only unmounting it gets the page on top.
 */
export function UpdatingGate({ children }: { children: ReactNode }) {
    const { followedUpdate } = useController()
    const shown = isShownUpdate(followedUpdate)
    useReleaseStatusOnConnect()
    useReturnAfterUpdate(shown)
    if (shown) return <UpdatingPage update={followedUpdate} />
    return (
        <View className="flex-1">
            {children}
            {followedUpdate.phase === 'finished' ? (
                <UpdateNotice result={followedUpdate.result} />
            ) : null}
        </View>
    )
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

function useReleaseStatusOnConnect() {
    const { status, getReleaseStatus } = useController()
    const live = isConnected(status)
    useEffect(() => {
        if (live) void getReleaseStatus().catch(() => {})
    }, [live, getReleaseStatus, status.mode])
}

function UpdatingPage({ update }: { update: ShownUpdate }) {
    const { activeHome } = useHomeSession()
    const home = activeHome?.name ?? 'your Home'
    const heading = pageHeading(update, home)

    return (
        <View className="flex-1 bg-background">
            <StyledSafeAreaView className="flex-1 justify-center gap-6 p-8">
                <Text
                    accessibilityRole="header"
                    className="font-semibold text-2xl text-foreground"
                >
                    {heading}
                </Text>
                <View accessibilityLiveRegion="polite" className="gap-3">
                    <UpdateState update={update} />
                </View>
                <Text className="text-muted-foreground text-sm">
                    Controls are paused until the update finishes.
                </Text>
            </StyledSafeAreaView>
        </View>
    )
}

function pageHeading(update: ShownUpdate, home: string): string {
    switch (update.phase) {
        case 'rollbackStuck':
            return 'A rollback is stuck'
        case 'updating':
        case 'restarting':
            return update.kind === 'install'
                ? `Updating ${home}`
                : `Rolling back ${home}`
        default: {
            const _exhaustive: never = update
            return _exhaustive
        }
    }
}

function UpdateState({ update }: { update: ShownUpdate }) {
    switch (update.phase) {
        case 'updating':
            return <UpdateProgress update={update} />
        case 'restarting':
            return (
                <>
                    <Text className="text-foreground">Restarting…</Text>
                    <Text className="text-muted-foreground text-sm">
                        The Controller is restarting. Nemu reconnects on its
                        own.
                    </Text>
                </>
            )
        case 'rollbackStuck':
            return (
                <Text className="text-foreground">
                    The rollback could not finish. The Controller keeps retrying
                    it.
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
                <Text className="font-mono text-foreground text-sm">
                    {kind === 'install'
                        ? `Installing Release ${target}`
                        : `Returning to Release ${target}`}
                </Text>
            ) : null}
            <Text className="text-foreground">
                Step {index} of {steps.length}: {updateStepLabel[step]}
            </Text>
            {stepMeasured(stepProgress) ? (
                <>
                    <StepBar progress={stepProgress} />
                    <Text className="text-muted-foreground text-sm">
                        {stepProgressCopy(step, stepProgress)}
                    </Text>
                </>
            ) : null}
        </>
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

function UpdateNotice({ result }: { result: UpdateResult }) {
    const [shown, setShown] = useState(true)
    useEffect(() => {
        setShown(true)
        const timer = setTimeout(() => setShown(false), UPDATE_NOTICE_MS)
        return () => clearTimeout(timer)
    }, [result])
    if (!shown) return null
    return (
        <View
            className="absolute inset-x-4 top-16 rounded-xl bg-foreground px-4 py-3"
            pointerEvents="none"
        >
            <Text accessibilityRole="alert" className="text-background">
                {updateFinishedNotice(result)}
            </Text>
        </View>
    )
}
