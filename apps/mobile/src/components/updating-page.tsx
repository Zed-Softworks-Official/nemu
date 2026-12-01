import { type FollowedUpdate, useController } from '@nemu/controller'
import type { StepProgress, UpdateResult, UpdateStep } from '@nemu/protocol'
import { type Href, usePathname, useRouter } from 'expo-router'
import { styled } from 'nativewind'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { useHomeSession } from '~/components/home-session'
import { Text } from '~/components/ui/text'
import { isConnected } from '~/lib/connection'

const StyledSafeAreaView = styled(SafeAreaView)

/** How long the notice that an Update ended stays up. */
const UPDATE_NOTICE_MS = 8_000

const STEP_LABELS: Record<UpdateStep, string> = {
    preparing: 'Preparing',
    installing: 'Installing',
    checkingHealth: 'Checking health',
    rollingBack: 'Rolling back',
}

type ShownUpdate = Extract<
    FollowedUpdate,
    { phase: 'updating' | 'restarting' | 'rollbackStuck' }
>

function isShown(update: FollowedUpdate): update is ShownUpdate {
    return (
        update.phase === 'updating' ||
        update.phase === 'restarting' ||
        update.phase === 'rollbackStuck'
    )
}

/**
 * Replaces the whole app with the Updating page while the Controller runs an
 * Update, whoever started it, and hands back with a short notice when it
 * ends. The page has no way out: the Controller refuses Commands meanwhile.
 * Replacing, rather than covering, also closes any open sheet, which a
 * native sheet would otherwise keep above the page.
 */
export function UpdatingGate({ children }: { children: ReactNode }) {
    const { followedUpdate } = useController()
    const shown = isShown(followedUpdate)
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
    const pathname = usePathname()
    const open = useRef(pathname)
    const returnTo = useRef<string | null>(null)
    useEffect(() => {
        if (shown) {
            returnTo.current ??= open.current
            return
        }
        if (returnTo.current !== null) {
            const path = returnTo.current
            returnTo.current = null
            if (path !== pathname) router.replace(path as Href)
            return
        }
        open.current = pathname
    }, [shown, pathname, router])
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
    const heading =
        update.phase === 'rollbackStuck'
            ? 'A rollback is stuck'
            : update.kind === 'install'
              ? `Updating ${home}`
              : `Rolling back ${home}`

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
                    {update.phase === 'updating' ? (
                        <UpdateProgress update={update} />
                    ) : update.phase === 'restarting' ? (
                        <>
                            <Text className="text-foreground">Restarting…</Text>
                            <Text className="text-muted-foreground text-sm">
                                The Controller is restarting. Nemu reconnects on
                                its own.
                            </Text>
                        </>
                    ) : (
                        <Text className="text-foreground">
                            The rollback could not finish. The Controller keeps
                            retrying it.
                        </Text>
                    )}
                </View>
                <Text className="text-muted-foreground text-sm">
                    Controls are paused until the update finishes.
                </Text>
            </StyledSafeAreaView>
        </View>
    )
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
                Step {index} of {steps.length}: {STEP_LABELS[step]}
            </Text>
            {stepProgress.total > 0 ? (
                <>
                    <StepBar progress={stepProgress} />
                    <Text className="text-muted-foreground text-sm">
                        {describeProgress(step, stepProgress)}
                    </Text>
                </>
            ) : null}
        </>
    )
}

function StepBar({ progress }: { progress: StepProgress }) {
    const { done, total } = progress
    const percent = Math.min(100, Math.round((done / total) * 100))
    return (
        <View
            accessibilityLabel="Step progress"
            accessibilityRole="progressbar"
            accessibilityValue={{ min: 0, max: total, now: done }}
            accessible
            className="h-2 overflow-hidden rounded-full bg-muted"
        >
            <View
                className="h-full rounded-full bg-primary"
                style={{ width: `${percent}%` }}
            />
        </View>
    )
}

function describeProgress(step: UpdateStep, { done, total }: StepProgress) {
    switch (step) {
        case 'checkingHealth':
            return `${done} of ${total} seconds healthy`
        case 'installing':
            return `${done} of ${total} services restarted`
        case 'preparing':
        case 'rollingBack':
            return `${Math.min(100, Math.round((done / total) * 100))}% copied`
    }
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
                {describeEnd(result)}
            </Text>
        </View>
    )
}

function describeEnd(result: UpdateResult): string {
    switch (result.outcome) {
        case 'installed':
            return result.platformVersion
                ? `Updated to ${result.platformVersion}`
                : 'Update installed'
        case 'rolledBack':
            return 'Rolled back'
        case 'rollbackStuck':
            return 'The rollback could not finish'
    }
}
