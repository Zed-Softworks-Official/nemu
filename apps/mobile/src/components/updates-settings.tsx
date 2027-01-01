import { type FollowedUpdate, useController } from '@nemu/controller'
import {
    backgroundUpdateCopy,
    homeTimezoneCopy,
    INSTALL_ACCEPTED,
    lastUpdateCopy,
    osUpdateResultCopy,
    rollbackReasonCopy,
    UPDATE_WINDOW_DETAIL,
    updateWindowOptions,
    updateWindowProblem,
    updateWindowRefusalCopy,
    waitingUpdates,
} from '@nemu/controller/update-copy'
import { useUpdates } from '@nemu/controller/updates'
import type {
    LocalReleaseStatus,
    OsStatus,
    UpdateResult,
    UpdateStatusResponse,
    UpdateWindow,
} from '@nemu/protocol'
import { useRouter, useSegments } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { View } from 'react-native'

import { useHomeSession } from '~/components/home-session'
import { useInstallAccepted } from '~/components/install-accepted'
import { useLastKnownRole } from '~/components/membership-role'
import { NativePicker } from '~/components/native-picker'
import { OsFallback } from '~/components/os-fallback'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { errorMessage, isConnected } from '~/lib/connection'
import { updateSheetHref } from '~/lib/tab-routes'

const CHANNEL_LABELS: Record<LocalReleaseStatus['channel'], string> = {
    stable: 'Stable',
    canary: 'Canary',
}

export function UpdatesSettings() {
    const { activeHome } = useHomeSession()
    const { status } = useController()
    const { read, refresh } = useUpdates()
    const live = isConnected(status)
    const liveWhenOpened = useRef(live)
    useEffect(() => {
        if (liveWhenOpened.current) void refresh()
    }, [refresh])

    return (
        <View className="gap-5">
            <Text className="font-semibold text-foreground text-lg">
                Updates
            </Text>
            {live ? null : (
                <Text className="text-muted-foreground text-sm">
                    Connect to {activeHome?.name ?? 'this Home'} to see its
                    updates.
                </Text>
            )}
            {read.kind === 'checking' || read.kind === 'read' ? (
                <HomeUpdates
                    checked={read.kind === 'read' ? read.installed : null}
                    installed={read.installed}
                    live={live}
                />
            ) : !live ? null : read.kind === 'error' ? (
                <Text accessibilityRole="alert" className="text-sm">
                    {errorMessage(
                        read.error,
                        'Nemu couldn’t check for updates.'
                    )}
                </Text>
            ) : (
                <Text className="text-muted-foreground text-sm">
                    Checking for updates…
                </Text>
            )}
        </View>
    )
}

function HomeUpdates({
    installed,
    checked,
    live,
}: {
    installed: LocalReleaseStatus
    checked: UpdateStatusResponse | null
    live: boolean
}) {
    const role = useLastKnownRole()
    const owner = role === 'owner'
    const { os } = installed
    return (
        <>
            <View className="gap-2">
                <VersionRow
                    label="Release"
                    version={installed.platformVersion}
                />
                {os ? (
                    <VersionRow label="Nemu OS" version={os.osVersion} />
                ) : null}
            </View>
            <WhatWaits
                checked={checked}
                installed={installed}
                live={live}
                owner={owner}
            />
            {role ? <LastOsUpdate owner={owner} /> : null}
            {owner && os ? <UpdateWindowSetting live={live} os={os} /> : null}
            {owner ? (
                <ReleaseMaintenance installed={installed} live={live} />
            ) : null}
        </>
    )
}

function VersionRow({ label, version }: { label: string; version: string }) {
    return (
        <View className="flex-row justify-between gap-4">
            <Text className="text-muted-foreground text-sm">{label}</Text>
            <Text className="font-mono text-foreground text-sm">{version}</Text>
        </View>
    )
}

const LOST_DURING_UPDATE: ReadonlySet<FollowedUpdate['phase']> = new Set([
    'unreachable',
    'osRestarting',
    'osUnreachable',
])

function WhatWaits({
    installed,
    checked,
    live,
    owner,
}: {
    installed: LocalReleaseStatus
    checked: UpdateStatusResponse | null
    live: boolean
    owner: boolean
}) {
    const router = useRouter()
    const segments = useSegments()
    const { followedUpdate } = useController()
    const { accepted } = useInstallAccepted()
    if (LOST_DURING_UPDATE.has(followedUpdate.phase)) return null
    const underWay =
        backgroundUpdateCopy(followedUpdate) ??
        (accepted ? INSTALL_ACCEPTED : null)
    if (underWay) {
        return (
            <Text
                accessibilityLiveRegion="polite"
                className="text-foreground leading-relaxed"
            >
                {underWay}
            </Text>
        )
    }
    const { title, detail, install } = waitingUpdates(installed, checked)
    return (
        <View className="gap-3">
            <View className="gap-1">
                <Text className="font-medium text-foreground">{title}</Text>
                {detail ? (
                    <Text className="text-muted-foreground text-sm leading-relaxed">
                        {detail}
                    </Text>
                ) : null}
            </View>
            {owner && install ? (
                <View className="flex-row">
                    <Button
                        disabled={!live || installed.maintenanceMode}
                        onPress={() => router.push(updateSheetHref(segments))}
                        title="Install now"
                    />
                </View>
            ) : null}
        </View>
    )
}

function LastOsUpdate({ owner }: { owner: boolean }) {
    const { lastOsResult } = useUpdates()
    if (!lastOsResult || lastOsResult.outcome === 'installed') return null
    if (owner && lastOsResult.outcome === 'fellBack') return <OsFallback />
    return (
        <Text className="text-muted-foreground text-sm leading-relaxed">
            {osUpdateResultCopy(lastOsResult)}
        </Text>
    )
}

const STATUS_FOLLOWS_SAVE_MS = 35_000

function UpdateWindowSetting({ os, live }: { os: OsStatus; live: boolean }) {
    const { connection } = useController()
    const { refresh } = useUpdates()
    const { start, end, timezone } = os.updateWindow
    const [saved, setSaved] = useState<UpdateWindow>({ start, end })
    const [picked, setPicked] = useState<UpdateWindow | null>(null)
    const [saving, setSaving] = useState(false)
    const [refusal, setRefusal] = useState<string | null>(null)
    const savedHere = useRef(false)
    const shown = picked ?? saved
    const problem = updateWindowProblem(shown)
    const changed = shown.start !== saved.start || shown.end !== saved.end
    const statusIsBehind = saved.start !== start || saved.end !== end

    useEffect(() => setSaved({ start, end }), [start, end])

    useEffect(() => {
        let current = true
        connection.getUpdateWindow().then(
            (window) => {
                if (current && !savedHere.current) setSaved(window)
            },
            () => {}
        )
        return () => {
            current = false
        }
    }, [connection])

    useEffect(() => {
        if (!statusIsBehind) return
        const timer = setTimeout(() => void refresh(), STATUS_FOLLOWS_SAVE_MS)
        return () => clearTimeout(timer)
    }, [statusIsBehind, refresh])

    function pick(change: Partial<UpdateWindow>) {
        setPicked({ ...shown, ...change })
        setRefusal(null)
    }

    async function save() {
        setSaving(true)
        setRefusal(null)
        try {
            const window = await connection.setUpdateWindow(shown)
            savedHere.current = true
            setSaved(window)
            setPicked(null)
            void refresh()
        } catch (cause) {
            setRefusal(
                updateWindowRefusalCopy(cause) ??
                    errorMessage(cause, 'The Update window wasn’t saved.')
            )
        } finally {
            setSaving(false)
        }
    }

    const reason = problem ?? refusal
    return (
        <View className="gap-2">
            <View className="gap-1">
                <Text className="font-medium text-foreground">
                    Update window
                </Text>
                <Text className="text-muted-foreground text-sm leading-relaxed">
                    {UPDATE_WINDOW_DETAIL}
                </Text>
            </View>
            <NativePicker
                disabled={!live || saving}
                label="Start"
                onChange={(next) => pick({ start: next })}
                options={updateWindowOptions(shown.start)}
                selected={shown.start}
            />
            <NativePicker
                disabled={!live || saving}
                label="End"
                onChange={(next) => pick({ end: next })}
                options={updateWindowOptions(shown.end)}
                selected={shown.end}
            />
            <Text className="text-muted-foreground text-sm leading-relaxed">
                {homeTimezoneCopy(timezone)}
            </Text>
            {reason ? (
                <Text
                    accessibilityRole="alert"
                    className="text-destructive text-sm"
                >
                    {reason}
                </Text>
            ) : null}
            <View className="flex-row pt-1">
                <Button
                    accessibilityLabel="Save Update window"
                    disabled={!live || saving || !changed || problem !== null}
                    onPress={() => void save()}
                    title={saving ? 'Saving…' : 'Save'}
                    variant="outline"
                />
            </View>
        </View>
    )
}

const ROLLBACK_NOT_STARTED = 'The Controller did not start the rollback'

function ReleaseMaintenance({
    installed,
    live,
}: {
    installed: LocalReleaseStatus
    live: boolean
}) {
    const { rollbackRelease } = useController()
    const [confirming, setConfirming] = useState(false)
    const [starting, setStarting] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const { maintenanceMode, rollbackStuck, lastUpdateResult } = installed
    const canRollBack = installed.rollbackSnapshotAvailable || rollbackStuck
    const rollbackOff = !live || starting || (maintenanceMode && !rollbackStuck)

    async function rollBack() {
        if (rollbackOff) return
        setStarting(true)
        setError(null)
        try {
            const { started } = await rollbackRelease()
            if (!started) throw new Error(ROLLBACK_NOT_STARTED)
        } catch (cause) {
            setError(errorMessage(cause, ROLLBACK_NOT_STARTED))
            setConfirming(false)
        } finally {
            setStarting(false)
        }
    }

    return (
        <View className="gap-3">
            <View className="gap-2">
                <View className="flex-row justify-between gap-4">
                    <Text className="text-muted-foreground text-sm">
                        Channel
                    </Text>
                    <Text className="text-foreground text-sm">
                        {CHANNEL_LABELS[installed.channel]}
                    </Text>
                </View>
                {lastUpdateResult ? (
                    <LastReleaseUpdate result={lastUpdateResult} />
                ) : null}
            </View>
            {maintenanceMode ? (
                <Text accessibilityRole="alert" className="text-sm">
                    {rollbackStuck
                        ? 'A rollback could not finish. The Controller keeps retrying, or you can retry it now.'
                        : 'The Controller is in maintenance while a Release is installed or rolled back.'}
                </Text>
            ) : null}
            {canRollBack && confirming ? (
                <View className="gap-3">
                    <Text className="text-sm">
                        The Controller restarts and goes back to the previous
                        Release with the Home data saved before the last update.
                        Changes made since then are lost.
                    </Text>
                    <View className="flex-row gap-3">
                        <Button
                            disabled={rollbackOff}
                            onPress={rollBack}
                            title="Roll back now"
                            variant="destructive"
                        />
                        <Button
                            disabled={starting}
                            onPress={() => setConfirming(false)}
                            title="Cancel"
                            variant="ghost"
                        />
                    </View>
                </View>
            ) : canRollBack ? (
                <View className="flex-row">
                    <Button
                        disabled={rollbackOff}
                        onPress={() => setConfirming(true)}
                        title="Roll back"
                        variant="outline"
                    />
                </View>
            ) : null}
            {error ? (
                <Text accessibilityRole="alert" className="text-destructive">
                    {error}
                </Text>
            ) : null}
        </View>
    )
}

function LastReleaseUpdate({ result }: { result: UpdateResult }) {
    return (
        <View className="gap-1">
            <Text className="text-muted-foreground text-sm">
                Last update: {lastUpdateCopy(result)}.
            </Text>
            {result.outcome === 'rolledBack' && result.reason ? (
                <Text className="text-muted-foreground text-sm">
                    {rollbackReasonCopy[result.reason]}
                </Text>
            ) : null}
        </View>
    )
}
