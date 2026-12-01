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
import { openScreenHref } from '~/lib/tab-routes'

const StyledSafeAreaView = styled(SafeAreaView)

/** How long the notice that an Update ended stays up. */
const UPDATE_NOTICE_MS = 8_000

/**
 * Replaces the whole app with the Updating page while the Controller runs an
 * Update, whoever started it, and hands back with a short notice when it
 * ends. The page has no way out: the Controller refuses Commands meanwhile.
 * Replacing, rather than covering, also closes any open sheet, which a
 * native sheet would otherwise keep above the page.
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

/**
 * The navigators remount when the page hands back, so this returns to the
 * screen that was open when the page took over.
 */
function useReturnAfterUpdate(shown: boolean) {
    const router = useRouter()
    const segments = useSegments()
    const open = useRef(openScreenHref(segments))
    const returnTo = useRef<ReturnType<typeof openScreenHref> | null>(null)
    useEffect(() => {
        if (shown) {
            returnTo.current ??= open.current
            return
        }
        if (returnTo.current !== null) {
            const screen = returnTo.current
            returnTo.current = null
            if (screen !== openScreenHref(segments)) router.replace(screen)
            return
        }
        open.current = openScreenHref(segments)
    }, [shown, segments, router])
}

/**
 * The follower learns of an Update from Release status reads. Reading on
 * every connect shows one the hourly check started while the app was away.
 */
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

/** Says how the Update ended, then goes. Members see no Platform version. */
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
