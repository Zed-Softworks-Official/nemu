'use client'

import {
    type Confirmation,
    type FollowedUpdate,
    failureTitle,
    ROLL_BACK_CONFIRMATION,
    unreachableDetail,
    useController,
} from '@nemu/controller'
import {
    backgroundUpdateCopy,
    homeTimezoneCopy,
    INSTALL_ACCEPTED,
    INSTALL_CONFIRMATION,
    installOsReleaseRefusalCopy,
    LAST_RELEASE_UPDATE,
    lastUpdateCopy,
    MAINTENANCE_MODE,
    osUpdateResultCopy,
    rollbackReasonCopy,
    rollbackStuckCopy,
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
import { RefreshCwIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { SelectField } from '~/components/automations/form-controls'
import { ConfirmButton } from '~/components/confirm-button'
import { TryAgain } from '~/components/states'
import { FallbackNotice } from '~/components/updates/fallback-notice'
import { currentPath, handOffToOtherDashboard } from '~/lib/channel-handoff'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'
import { useLastKnownSession } from '~/lib/use-last-known'
import { useConnected } from '~/lib/use-on-reconnect'

const UPDATE_NOT_STARTED = 'The Controller did not start the update'
const ROLLBACK_NOT_STARTED = 'The Controller did not start the rollback'

const CANARY_CONFIRMATION: Confirmation = {
    title: 'Switch to the Canary channel?',
    body: 'Canary is the development channel, and its Releases may break things in this Home. Switching may install the latest Canary Release right away, and switching back to Stable does not undo it. Stay on Stable for a Home people rely on.',
    action: 'Switch to Canary',
    busy: 'Switching…',
}

export function UpdatesCard({ controllerId }: { controllerId: string | null }) {
    const { status, followedUpdate } = useController()
    const { read, refresh, lastOsResult, fallback, dismissFallback } =
        useUpdates()
    const connected = useConnected()
    const role = useLastKnownSession()?.role
    const isOwner = role === 'owner'
    const checked = read.kind === 'read' ? read.installed : null
    const installed =
        read.kind === 'checking' || read.kind === 'read' ? read.installed : null
    const background = backgroundUpdateCopy(followedUpdate)
    const checking =
        connected && (read.kind === 'reading' || read.kind === 'checking')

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
                            busy={checking}
                            disabled={checking || !connected}
                            onClick={() => void refresh()}
                            size="sm"
                            variant="outline"
                        >
                            <RefreshCwIcon data-icon="inline-start" />
                            {checking ? 'Checking…' : 'Check'}
                        </Button>
                    </CardAction>
                ) : null}
            </CardHeader>
            <CardContent className="space-y-6">
                {!installed && status.mode === 'offline' ? (
                    <p className="text-muted-foreground text-sm">
                        {unreachableDetail.nothingLoaded('Updates')}
                    </p>
                ) : read.kind === 'error' && connected ? (
                    <Notice
                        action={<TryAgain onClick={refresh} />}
                        description={failure(read.error)}
                        title={failureTitle.checkForUpdates}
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
    const connected = useConnected()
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
                        disabled={!connected}
                        onInstall={() => void startInstall(offer)}
                        releaseNotes={
                            offer === 'release'
                                ? checked?.availableRelease?.releaseNotes
                                : osReleaseNotes(installed.os)
                        }
                    />
                ) : null}
            </div>
            <Problem title={failureTitle.startUpdate}>{error}</Problem>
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
    disabled,
    releaseNotes,
    onInstall,
}: {
    busy: boolean
    disabled: boolean
    releaseNotes: string | null | undefined
    onInstall: () => void
}) {
    return (
        <AlertDialog>
            <AlertDialogTrigger asChild>
                <Button busy={busy} disabled={busy || disabled} size="sm">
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
                    <AlertDialogAction
                        disabled={busy || disabled}
                        onClick={onInstall}
                    >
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
                    <dt>{LAST_RELEASE_UPDATE}</dt>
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
    const connected = useConnected()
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
                    {UPDATE_WINDOW_DETAIL}{' '}
                    {homeTimezoneCopy(reported.timezone, 'browser')}
                </p>
            </div>
            <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-[minmax(0,10rem)_minmax(0,10rem)_auto] sm:justify-start">
                <SelectField
                    disabled={!connected}
                    label="Start"
                    onChange={(start) => change({ start })}
                    options={updateWindowOptions(shown.start)}
                    value={shown.start}
                />
                <SelectField
                    disabled={!connected}
                    label="End"
                    onChange={(end) => change({ end })}
                    options={updateWindowOptions(shown.end)}
                    value={shown.end}
                />
                <Button
                    busy={busy}
                    className="w-fit"
                    disabled={
                        busy ||
                        !connected ||
                        problem !== null ||
                        sameWindow(shown, current)
                    }
                    onClick={() => void save()}
                    variant="outline"
                >
                    {busy ? 'Saving…' : 'Save'}
                </Button>
            </div>
            {problem ? <Notice title={problem} tone="destructive" /> : null}
            <Problem title={failureTitle.saveUpdateWindow}>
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
    const connected = useConnected()
    const switching = useRequest()
    const rollback = useRequest()
    const {
        channel,
        maintenanceMode,
        rollbackStuck,
        rollbackSnapshotAvailable,
    } = installed
    const blocked =
        switching.busy ||
        rollback.busy ||
        !connected ||
        (maintenanceMode && !rollbackStuck)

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
                    <Button
                        {...choice(channel === 'stable')}
                        busy={channel === 'canary' && switching.busy}
                        disabled={blocked || channel === 'stable'}
                        onClick={() => switchTo('stable')}
                        size="sm"
                    >
                        {channel === 'canary' && switching.busy
                            ? CANARY_CONFIRMATION.busy
                            : 'Stable'}
                    </Button>
                    <ConfirmButton
                        {...choice(channel === 'canary')}
                        busy={channel === 'stable' && switching.busy}
                        confirmation={CANARY_CONFIRMATION}
                        disabled={blocked || channel === 'canary'}
                        onConfirm={() => switchTo('canary')}
                    >
                        Canary
                    </ConfirmButton>
                </div>
            </div>
            <Problem title="Couldn’t switch the Release channel">
                {switching.error}
            </Problem>
            {maintenanceMode && !rollbackStuck ? (
                <output className="block text-sm">{MAINTENANCE_MODE}</output>
            ) : null}
            {rollbackStuck ? (
                <Notice
                    action={
                        <ConfirmButton
                            busy={rollback.busy}
                            confirmation={ROLL_BACK_CONFIRMATION}
                            disabled={blocked}
                            onConfirm={rollBack}
                            variant="outline"
                        >
                            Try again
                        </ConfirmButton>
                    }
                    description={rollbackStuckCopy.tryAgain}
                    title={rollbackStuckCopy.title}
                    tone="destructive"
                />
            ) : rollbackSnapshotAvailable ? (
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="text-muted-foreground text-sm">
                        Previous Release
                    </p>
                    <ConfirmButton
                        busy={rollback.busy}
                        confirmation={ROLL_BACK_CONFIRMATION}
                        disabled={blocked}
                        onConfirm={rollBack}
                        variant="outline"
                    >
                        Roll back
                    </ConfirmButton>
                </div>
            ) : null}
            <Problem title={failureTitle.rollBack}>{rollback.error}</Problem>
        </div>
    )
}

function choice(chosen: boolean) {
    return {
        'aria-pressed': chosen,
        className: chosen ? 'disabled:opacity-100' : undefined,
        variant: chosen ? ('secondary' as const) : ('outline' as const),
    }
}
