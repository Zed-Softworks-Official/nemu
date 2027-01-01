'use client'

import {
    type FollowedUpdate,
    useController,
    useControllerSession,
} from '@nemu/controller'
import {
    backgroundUpdateCopy,
    homeTimezoneCopy,
    INSTALL_ACCEPTED,
    INSTALL_CONFIRMATION,
    installOsReleaseRefusalCopy,
    lastUpdateCopy,
    osUpdateResultCopy,
    rollbackReasonCopy,
    UPDATE_WINDOW_DETAIL,
    updateWindowOptions,
    updateWindowProblem,
    updateWindowRefusalCopy,
    type WaitingUpdates,
    waitingUpdates,
} from '@nemu/controller/update-copy'
import { useUpdates } from '@nemu/controller/updates'
import type {
    ApplyUpdateResponse,
    LocalReleaseStatus,
    OsStatus,
    ReleaseChannel,
    UpdateStatusResponse,
    UpdateWindow,
} from '@nemu/protocol'
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogMedia,
    AlertDialogTitle,
    AlertDialogTrigger,
} from '@nemu/ui/components/alert-dialog'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardAction,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Notice } from '@nemu/ui/components/notice'
import { Separator } from '@nemu/ui/components/separator'
import {
    LoaderCircleIcon,
    RefreshCwIcon,
    TriangleAlertIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { SelectField } from '~/components/automations/form-controls'
import { FallbackNotice } from '~/components/updates/fallback-notice'
import { currentPath, handOffToOtherDashboard } from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'

const UPDATE_NOT_STARTED = 'The Controller did not start the update'
const ROLLBACK_NOT_STARTED = 'The Controller did not start the rollback'

export function UpdatesCard({ controllerId }: { controllerId: string | null }) {
    const { status, followedUpdate } = useController()
    const { read, refresh, lastOsResult, fallback, dismissFallback } =
        useUpdates()
    const connected = status.mode === 'lan' || status.mode === 'relay'
    const role = useControllerSession()?.role
    const isOwner = role === 'owner' && connected
    const checked = read.kind === 'read' ? read.installed : null
    const installed =
        read.kind === 'checking' || read.kind === 'read' ? read.installed : null
    const background = backgroundUpdateCopy(followedUpdate)
    const checking = read.kind === 'reading' || read.kind === 'checking'

    return (
        <Card>
            <CardHeader>
                <CardTitle>Updates</CardTitle>
                <CardDescription>
                    Your Controller installs updates by itself.
                </CardDescription>
                {isOwner && read.kind !== 'error' ? (
                    <CardAction>
                        <Button
                            disabled={checking}
                            onClick={() => void refresh()}
                            size="sm"
                            variant="outline"
                        >
                            {checking ? (
                                <Busy />
                            ) : (
                                <RefreshCwIcon data-icon="inline-start" />
                            )}
                            {checking ? 'Checking…' : 'Check'}
                        </Button>
                    </CardAction>
                ) : null}
            </CardHeader>
            <CardContent className="space-y-6">
                {!connected ? (
                    <p className="text-muted-foreground text-sm">
                        Connect to the Controller to see updates.
                    </p>
                ) : read.kind === 'error' ? (
                    <Notice
                        action={
                            isOwner ? (
                                <Button
                                    onClick={() => void refresh()}
                                    size="sm"
                                    variant="outline"
                                >
                                    <RefreshCwIcon data-icon="inline-start" />
                                    Try again
                                </Button>
                            ) : null
                        }
                        description={failure(read.error)}
                        title="Couldn’t check for updates"
                        tone="destructive"
                    />
                ) : background || !installed ? (
                    <p className="font-medium text-sm">
                        {background ?? 'Checking for updates…'}
                    </p>
                ) : (
                    <Waiting
                        checked={checked}
                        installed={installed}
                        isOwner={isOwner}
                    />
                )}
                {lastOsResult?.outcome === 'failed' ||
                (lastOsResult?.outcome === 'fellBack' && role === 'member') ? (
                    <p className="text-muted-foreground text-sm">
                        {osUpdateResultCopy(lastOsResult)}
                    </p>
                ) : null}
                {isOwner && fallback ? (
                    <FallbackNotice
                        onDismiss={dismissFallback}
                        result={fallback}
                    />
                ) : null}
                {installed ? (
                    <Versions installed={installed} isOwner={isOwner} />
                ) : null}
                {isOwner && installed ? (
                    <>
                        {installed.os ? (
                            <>
                                <Separator />
                                <UpdateWindowForm
                                    onSaved={() => void refresh()}
                                    reported={installed.os.updateWindow}
                                />
                            </>
                        ) : null}
                        <Separator />
                        <ReleaseControls
                            controllerId={controllerId}
                            installed={installed}
                            refresh={refresh}
                        />
                    </>
                ) : null}
            </CardContent>
        </Card>
    )
}

function failure(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

function requireStarted({ started }: ApplyUpdateResponse, refusal: string) {
    if (!started) throw new Error(refusal)
}

function useRequest(describe: (error: unknown) => string = failure) {
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const run = async (request: () => Promise<void>) => {
        setBusy(true)
        setError(null)
        try {
            await request()
        } catch (cause) {
            setError(describe(cause))
        } finally {
            setBusy(false)
        }
    }
    return { busy, error, run }
}

function Problem({
    title,
    children,
}: {
    title: string
    children: string | null
}) {
    return children ? (
        <Notice description={children} title={title} tone="destructive" />
    ) : null
}

function Busy() {
    return (
        <LoaderCircleIcon className="animate-spin" data-icon="inline-start" />
    )
}

function Waiting({
    installed,
    checked,
    isOwner,
}: {
    installed: LocalReleaseStatus
    checked: UpdateStatusResponse | null
    isOwner: boolean
}) {
    const { followedUpdate, installRelease, installOsRelease } = useController()
    const [acceptedIn, setAcceptedIn] = useState<
        FollowedUpdate['phase'] | null
    >(null)
    const accepted = acceptedIn === followedUpdate.phase
    const { busy, error, run } = useRequest(
        (cause) => installOsReleaseRefusalCopy(cause) ?? failure(cause)
    )
    const { title, detail, install } = waitingUpdates(installed, checked)
    const offer = accepted || installed.rollbackStuck ? null : install

    const startInstall = (what: NonNullable<WaitingUpdates['install']>) =>
        run(async () => {
            requireStarted(
                what === 'release'
                    ? await installRelease(
                          checked?.availableRelease?.platformVersion
                      )
                    : await installOsRelease(),
                UPDATE_NOT_STARTED
            )
            setAcceptedIn(followedUpdate.phase)
        })

    return (
        <div className="space-y-2">
            <div className="flex flex-col items-start gap-3 sm:flex-row sm:justify-between">
                <div className="space-y-1">
                    <p className="font-medium text-sm">{title}</p>
                    {accepted || detail ? (
                        <p className="text-muted-foreground text-sm">
                            {accepted ? INSTALL_ACCEPTED : detail}
                        </p>
                    ) : null}
                </div>
                {isOwner && offer ? (
                    <InstallNow
                        busy={busy}
                        onInstall={() => void startInstall(offer)}
                        releaseNotes={
                            offer === 'release'
                                ? checked?.availableRelease?.releaseNotes
                                : osReleaseNotes(installed.os)
                        }
                    />
                ) : null}
            </div>
            <Problem title="Couldn’t start the update">{error}</Problem>
        </div>
    )
}

function osReleaseNotes(os: OsStatus | undefined): string | null {
    return os?.osRelease.result === 'available'
        ? os.osRelease.releaseNotes
        : null
}

function InstallNow({
    busy,
    releaseNotes,
    onInstall,
}: {
    busy: boolean
    releaseNotes: string | null | undefined
    onInstall: () => void
}) {
    return (
        <AlertDialog>
            <AlertDialogTrigger asChild>
                <Button disabled={busy} size="sm">
                    {busy ? <Busy /> : null}
                    {busy ? 'Starting…' : 'Install now'}
                </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>
                        {INSTALL_CONFIRMATION.title}
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                        {INSTALL_CONFIRMATION.detail}
                    </AlertDialogDescription>
                </AlertDialogHeader>
                {releaseNotes ? (
                    <div className="space-y-1 text-sm">
                        <p className="font-medium">What’s new</p>
                        <p className="max-h-48 overflow-y-auto whitespace-pre-line text-muted-foreground">
                            {releaseNotes}
                        </p>
                    </div>
                ) : null}
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction onClick={onInstall}>
                        Install now
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    )
}

function Versions({
    installed,
    isOwner,
}: {
    installed: LocalReleaseStatus
    isOwner: boolean
}) {
    const { platformVersion, os, lastUpdateResult } = installed
    const reason =
        isOwner && lastUpdateResult?.outcome === 'rolledBack'
            ? lastUpdateResult.reason
            : undefined
    return (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-muted-foreground text-xs">
            <dt>Release</dt>
            <dd className="break-all font-mono">{platformVersion}</dd>
            {os ? (
                <>
                    <dt>Nemu OS</dt>
                    <dd className="break-all font-mono">{os.osVersion}</dd>
                </>
            ) : null}
            {lastUpdateResult ? (
                <>
                    <dt>Last Release update</dt>
                    <dd>
                        <p>{lastUpdateCopy(lastUpdateResult)}</p>
                        {reason ? <p>{rollbackReasonCopy[reason]}</p> : null}
                    </dd>
                </>
            ) : null}
        </dl>
    )
}

function UpdateWindowForm({
    reported,
    onSaved,
}: {
    reported: OsStatus['updateWindow']
    onSaved: () => void
}) {
    const { connection } = useController()
    const { start, end } = reported
    const [draft, setDraft] = useState<UpdateWindow | null>(null)
    const [current, setCurrent] = useState<UpdateWindow>({ start, end })
    const [saved, setSaved] = useState(false)
    const { busy, error, run } = useRequest(
        (cause) => updateWindowRefusalCopy(cause) ?? failure(cause)
    )
    useEffect(() => setCurrent({ start, end }), [start, end])
    const shown = draft ?? current
    const problem = updateWindowProblem(shown)
    const change = (part: Partial<UpdateWindow>) =>
        setDraft({ ...shown, ...part })

    const save = () =>
        run(async () => {
            setCurrent(await connection.setUpdateWindow(shown))
            setSaved(true)
            setDraft((latest) => (latest === draft ? null : latest))
            onSaved()
        })

    return (
        <div className="space-y-3">
            <div className="space-y-1">
                <p className="font-medium text-sm">Update window</p>
                <p className="text-muted-foreground text-sm leading-relaxed">
                    {UPDATE_WINDOW_DETAIL} {homeTimezoneCopy(reported.timezone)}
                </p>
            </div>
            <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-[minmax(0,10rem)_minmax(0,10rem)_auto] sm:justify-start">
                <SelectField
                    label="Start"
                    onChange={(start) => change({ start })}
                    options={updateWindowOptions(shown.start)}
                    value={shown.start}
                />
                <SelectField
                    label="End"
                    onChange={(end) => change({ end })}
                    options={updateWindowOptions(shown.end)}
                    value={shown.end}
                />
                <Button
                    className="w-fit"
                    disabled={
                        busy || problem !== null || sameWindow(shown, current)
                    }
                    onClick={() => void save()}
                    variant="outline"
                >
                    {busy ? <Busy /> : null}
                    {busy ? 'Saving…' : 'Save'}
                </Button>
            </div>
            {problem ? <Notice title={problem} tone="destructive" /> : null}
            <Problem title="Couldn’t save the Update window">
                {problem ? null : error}
            </Problem>
            {saved && !draft ? (
                <output className="block text-muted-foreground text-xs">
                    Saved.
                </output>
            ) : null}
        </div>
    )
}

function sameWindow(one: UpdateWindow, other: UpdateWindow): boolean {
    return one.start === other.start && one.end === other.end
}

function ReleaseControls({
    installed,
    controllerId,
    refresh,
}: {
    installed: LocalReleaseStatus
    controllerId: string | null
    refresh: () => Promise<void>
}) {
    const { rollbackRelease, switchReleaseChannel } = useController()
    const switching = useRequest()
    const rollback = useRequest()
    const busy = switching.busy || rollback.busy
    const { channel, rollbackStuck, rollbackSnapshotAvailable } = installed

    const switchTo = (next: ReleaseChannel) =>
        void switching.run(async () => {
            await switchReleaseChannel(next)
            if (next !== DASHBOARD_CHANNEL && controllerId) {
                handOffToOtherDashboard(controllerId, currentPath())
            }
            await refresh()
        })

    const rollBack = () =>
        void rollback.run(async () =>
            requireStarted(await rollbackRelease(), ROLLBACK_NOT_STARTED)
        )

    return (
        <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-muted-foreground text-sm">Release channel</p>
                <div className="flex gap-2">
                    <ChannelButton
                        busy={busy}
                        chosen={channel === 'stable'}
                        onClick={() => switchTo('stable')}
                    >
                        Stable
                    </ChannelButton>
                    <AlertDialog>
                        <AlertDialogTrigger asChild>
                            <ChannelButton
                                busy={busy}
                                chosen={channel === 'canary'}
                            >
                                Canary
                            </ChannelButton>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                            <AlertDialogHeader>
                                <AlertDialogMedia>
                                    <TriangleAlertIcon />
                                </AlertDialogMedia>
                                <AlertDialogTitle>
                                    Switch to the Canary channel?
                                </AlertDialogTitle>
                                <AlertDialogDescription>
                                    Canary is the development channel, and its
                                    Releases may break things in this Home.
                                    Switching may install the latest Canary
                                    Release right away, and switching back to
                                    Stable does not undo it. Stay on Stable for
                                    a Home people rely on.
                                </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                                <AlertDialogCancel>Cancel</AlertDialogCancel>
                                <AlertDialogAction
                                    onClick={() => switchTo('canary')}
                                    variant="destructive"
                                >
                                    Switch to Canary
                                </AlertDialogAction>
                            </AlertDialogFooter>
                        </AlertDialogContent>
                    </AlertDialog>
                </div>
            </div>
            <Problem title="Couldn’t switch the Release channel">
                {switching.error}
            </Problem>
            {rollbackStuck ? (
                <Notice
                    action={
                        <RollBack
                            busy={rollback.busy}
                            disabled={busy}
                            label="Try again"
                            onConfirm={rollBack}
                        />
                    }
                    description="The Controller keeps trying, or you can try again now."
                    title="The rollback is stuck"
                    tone="destructive"
                />
            ) : rollbackSnapshotAvailable ? (
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="text-muted-foreground text-sm">
                        Previous Release
                    </p>
                    <RollBack
                        busy={rollback.busy}
                        disabled={busy}
                        label="Roll back"
                        onConfirm={rollBack}
                    />
                </div>
            ) : null}
            <Problem title="Couldn’t roll back">{rollback.error}</Problem>
        </div>
    )
}

function RollBack({
    label,
    busy,
    disabled,
    onConfirm,
}: {
    label: string
    busy: boolean
    disabled: boolean
    onConfirm: () => void
}) {
    return (
        <AlertDialog>
            <AlertDialogTrigger asChild>
                <Button disabled={disabled} size="sm" variant="outline">
                    {busy ? <Busy /> : null}
                    {busy ? 'Starting…' : label}
                </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>
                        Roll back to the previous Release?
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                        The Controller restarts and goes back to the previous
                        Release with the Home data saved before the last update.
                        Changes made since then are lost.
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                        onClick={onConfirm}
                        variant="destructive"
                    >
                        Roll back
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    )
}

function ChannelButton({
    chosen,
    busy,
    ...props
}: { chosen: boolean; busy: boolean } & React.ComponentProps<typeof Button>) {
    return (
        <Button
            {...props}
            aria-pressed={chosen}
            className={chosen ? 'disabled:opacity-100' : undefined}
            disabled={busy || chosen}
            size="sm"
            variant={chosen ? 'secondary' : 'outline'}
        />
    )
}
