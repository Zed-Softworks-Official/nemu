'use client'

import {
    type BackupEntry,
    type BackupKeyStore,
    type BackupsOverview,
    backupActionsOver,
    backupKeyFor,
    type CloudBackupSource,
    cloudBackupKeyFor,
    cloudBackupPlanState,
    deleteCloudBackup,
    downloadCloudBackup,
    isAnotherControllersBackup,
    isLastCloudBackup,
    lastBackupSummary,
    loadBackups,
    needsRestoreKey,
    needsRetirementConfirmation,
    newerReleaseToInstall,
    OLD_FILES_KEEP_OLD_KEY,
    PAIR_AGAIN_AFTER_RESTORE,
    type RestoreKey,
    readBackupHeader,
    restoreBackupFile,
    restoreCloudBackup,
    restoreDroppedThisClient,
    retentionLabel,
    saveLocalBackup,
    useController,
    useControllerSession,
} from '@nemu/controller'
import type { RestoreOutcome } from '@nemu/protocol'
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@nemu/ui/components/alert-dialog'
import { Badge } from '@nemu/ui/components/badge'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Input } from '@nemu/ui/components/input'
import { Switch } from '@nemu/ui/components/switch'
import {
    CloudIcon,
    DownloadIcon,
    FileIcon,
    KeyRoundIcon,
    TriangleAlertIcon,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { PageHeader } from '~/components/dashboard/page-header'
import { navigateAway } from '~/lib/navigate-away'
import { readFile } from '~/lib/read-file'
import { saveFile } from '~/lib/save-file'
import { RetirementConfirmation } from './retirement-confirmation'

type RestoreSource =
    | { kind: 'file'; file: Uint8Array; name: string }
    | { kind: 'cloud'; backupId: string; createdAt: number }

/** What the one confirmation dialog on the page is asking. */
type Pending =
    | {
          kind: 'restore'
          source: RestoreSource
          /** The backup is another Controller's (NEM-147). */
          needsRetirement: boolean
          /** This browser's key that opens the backup, if it holds one. */
          storedKey: RestoreKey | null
          /**
           * Ask for the Recovery Key: the Controller may not hold the key
           * that opens the backup, and this browser doesn't.
           */
          askKey: boolean
          /** Core refused for want of the key: the Recovery Key is needed. */
          keyRefusal: string | null
      }
    | { kind: 'deleteLocal'; entry: BackupEntry }
    | { kind: 'deleteCloud'; entry: BackupEntry; last: boolean }
    | { kind: 'cloudOff' }
    | { kind: 'replaceRecoveryKey' }

type RestoreState =
    | { kind: 'idle' }
    | { kind: 'running'; message: string }
    | { kind: 'done'; tone: 'ok' | 'error'; message: string }

export function formatBytes(bytes: number): string {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${bytes} B`
}

function formatWhen(ms: number): string {
    return new Date(ms).toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
    })
}

function errorText(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback
}

function backupFileName(now = new Date()): string {
    return `nemu-home-${now.toISOString().slice(0, 16).replace(':', '-')}.nemubackup`
}

function restoreOutcomeMessage(
    outcome: Exclude<RestoreOutcome, { state: 'running' }>
): { tone: 'ok' | 'error'; message: string } {
    if (outcome.state === 'restored') {
        return {
            tone: 'ok',
            message: outcome.migrated
                ? `The Home was restored. The backup came from Release ${outcome.platformVersion} and was brought up to date.`
                : 'The Home was restored.',
        }
    }
    if (outcome.platformVersion) {
        return {
            tone: 'error',
            message: `This backup comes from Release ${outcome.platformVersion}, newer than this Controller runs. Install that Release from Settings, then restore again. The Home was left as it was.`,
        }
    }
    return {
        tone: 'error',
        message: `The restore failed, so the Home was put back as it was: ${outcome.message}`,
    }
}

export type BackupsManagerProps = {
    /** Convex's Cloud backup; without it only local records show. */
    cloud: CloudBackupSource | null
    /** This browser's Backup keys, for a backup of another Controller. */
    backupKeyStore?: BackupKeyStore
}

/**
 * The Owner-only Backups page (NEM-463): every backup of the Home, newest
 * first, with the Cloud backup settings and the actions an Owner can take
 * from where this browser is. Members see none of it.
 */
export function BackupsManager({ cloud, backupKeyStore }: BackupsManagerProps) {
    const { connection, status } = useController()
    const session = useControllerSession()
    const isOwner = session?.role === 'owner'
    const connected = status.mode === 'lan' || status.mode === 'relay'
    const controllerId = status.controllerId ?? null
    const actions = backupActionsOver(status.mode)

    const [overview, setOverview] = useState<BackupsOverview | null>(null)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)
    const [busy, setBusy] = useState<string | null>(null)
    const [pending, setPending] = useState<Pending | null>(null)
    const [retired, setRetired] = useState(false)
    const [recoveryKey, setRecoveryKey] = useState('')
    const [restore, setRestore] = useState<RestoreState>({ kind: 'idle' })
    const [newRecoveryKey, setNewRecoveryKey] = useState<string | null>(null)
    const [backupTime, setBackupTime] = useState('')
    const fileInput = useRef<HTMLInputElement>(null)
    const restoring = restore.kind === 'running'

    const reload = useCallback(async () => {
        if (!controllerId) return
        try {
            const next = await loadBackups({ connection, controllerId, cloud })
            setOverview(next)
            setBackupTime(next.status?.backupTime ?? '')
            setLoadError(null)
        } catch (error) {
            setLoadError(errorText(error, 'Could not read the backups'))
        }
    }, [cloud, connection, controllerId])

    useEffect(() => {
        if (!isOwner || !connected || restoring) return
        void reload()
    }, [isOwner, connected, restoring, reload])

    async function act(name: string, run: () => Promise<void>) {
        setBusy(name)
        setActionError(null)
        try {
            await run()
        } catch (error) {
            setActionError(errorText(error, 'That didn’t work'))
        } finally {
            setBusy(null)
        }
    }

    const restoreNotice =
        restore.kind === 'running' ? (
            <Notice tone="info">{restore.message}</Notice>
        ) : restore.kind === 'done' ? (
            <Notice tone={restore.tone === 'ok' ? 'info' : 'error'}>
                {restore.message}
            </Notice>
        ) : null

    if (!session) {
        // A restore restarts the Controller, and one that doesn't know this
        // browser any more never answers again: keep saying how it went.
        return (
            <Page>
                {restoreNotice}
                <p className="text-muted-foreground text-sm">
                    {connected
                        ? 'Reading the Home…'
                        : 'Connect to the Home to see its backups.'}
                </p>
            </Page>
        )
    }
    if (!isOwner) {
        return (
            <Page>
                <p className="text-muted-foreground text-sm">
                    Backups are for the Home’s Owners.
                </p>
            </Page>
        )
    }

    const status_ = overview?.status ?? null
    const cloudHome = overview?.cloud ?? null
    const planState = cloudHome ? cloudBackupPlanState(cloudHome) : null
    const cloudOn = status_?.enabled ?? false
    const canTurnOn = planState?.kind === 'entitled'
    const keptCount =
        cloudHome?.backups.length ?? status_?.cloud?.backups ?? null
    const retention = cloudHome?.retention ?? status_?.cloud?.retention ?? null
    const entries = overview?.entries ?? []

    function closeDialog() {
        setPending(null)
        setRetired(false)
        setRecoveryKey('')
    }

    const olderKey = (generation: number | undefined) =>
        generation !== undefined &&
        overview?.keyGeneration != null &&
        generation < overview.keyGeneration

    async function pickFile(file: File | undefined) {
        if (!file || !controllerId) return
        const bytes = await readFile(file)
        const needsRetirement = isAnotherControllersBackup(bytes, controllerId)
        const storedKey = backupKeyStore
            ? await backupKeyFor(bytes, backupKeyStore)
            : null
        setPending({
            kind: 'restore',
            source: { kind: 'file', file: bytes, name: file.name },
            needsRetirement,
            storedKey,
            askKey:
                !storedKey &&
                (needsRetirement ||
                    olderKey(readBackupHeader(bytes)?.keyGeneration)),
            keyRefusal: null,
        })
    }

    async function pickCloud(entry: BackupEntry) {
        if (!controllerId) return
        const storedKey =
            entry.needsOldKey && backupKeyStore
                ? await cloudBackupKeyFor(
                      { controllerId, keyGeneration: entry.keyGeneration },
                      backupKeyStore
                  )
                : null
        setPending({
            kind: 'restore',
            source: {
                kind: 'cloud',
                backupId: entry.id,
                createdAt: entry.createdAt,
            },
            needsRetirement: false,
            storedKey,
            askKey: entry.needsOldKey && !storedKey,
            keyRefusal: null,
        })
    }

    async function runRestore(request: Extract<Pending, { kind: 'restore' }>) {
        const { source } = request
        const previousControllerRetired = request.needsRetirement && retired
        const typed = recoveryKey.trim()
        const key: RestoreKey | null = typed
            ? { recoveryKey: typed }
            : request.storedKey
        closeDialog()
        setRestore({
            kind: 'running',
            message:
                source.kind === 'file'
                    ? 'Sending the backup to the Controller…'
                    : 'The Controller is downloading the Cloud backup…',
        })
        const onStarted = () =>
            setRestore({
                kind: 'running',
                message:
                    'Restoring. The Controller restarts, so the Home is unavailable for a few minutes.',
            })
        try {
            const outcome =
                source.kind === 'file'
                    ? await restoreBackupFile(connection, {
                          file: source.file,
                          key,
                          previousControllerRetired,
                          onStarted,
                      })
                    : cloud
                      ? await restoreCloudBackup(connection, {
                            ...cloud,
                            backupId: source.backupId,
                            key,
                            previousControllerRetired,
                            onStarted,
                        })
                      : null
            if (!outcome) throw new Error('Nemu cloud is not available')
            setRestore({ kind: 'done', ...restoreOutcomeMessage(outcome) })
        } catch (error) {
            if (restoreDroppedThisClient(error)) {
                setRestore({
                    kind: 'done',
                    tone: 'ok',
                    message: `The Home was restored. ${PAIR_AGAIN_AFTER_RESTORE}`,
                })
                return
            }
            if (needsRetirementConfirmation(error)) {
                setRestore({ kind: 'idle' })
                setPending({
                    ...request,
                    needsRetirement: true,
                    askKey: request.askKey || !request.storedKey,
                })
                return
            }
            if (needsRestoreKey(error)) {
                setRestore({ kind: 'idle' })
                setPending({
                    ...request,
                    storedKey: null,
                    askKey: true,
                    keyRefusal: errorText(
                        error,
                        'The Controller doesn’t hold the key for this backup'
                    ),
                })
                return
            }
            const release = newerReleaseToInstall(error)
            setRestore({
                kind: 'done',
                tone: 'error',
                message: release
                    ? `This backup comes from Release ${release}, newer than this Controller runs. Install that Release from Settings, then restore again.`
                    : `The restore didn’t start: ${errorText(error, 'unknown error')}`,
            })
        }
    }

    async function confirmPending() {
        const request = pending
        if (!request) return
        if (request.kind === 'restore') {
            await runRestore(request)
            return
        }
        closeDialog()
        switch (request.kind) {
            case 'deleteLocal':
                await act('delete', async () => {
                    await connection.deleteLocalBackup(request.entry.id)
                    await reload()
                })
                return
            case 'deleteCloud':
                await act('delete', async () => {
                    if (!cloud) return
                    await deleteCloudBackup({
                        ...cloud,
                        backupId: request.entry.id,
                    })
                    await reload()
                })
                return
            case 'cloudOff':
                await act('cloud', async () => {
                    await connection.setCloudBackup(false)
                    await reload()
                })
                return
            case 'replaceRecoveryKey':
                await act('recoveryKey', async () => {
                    setNewRecoveryKey(await connection.replaceRecoveryKey())
                })
                return
        }
    }

    const confirmBlocked =
        pending?.kind === 'restore' &&
        ((pending.needsRetirement && !retired) ||
            (pending.keyRefusal !== null && !recoveryKey.trim()))

    return (
        <Page>
            {status_?.banner ? (
                <div
                    aria-label="Cloud backup"
                    className="flex gap-3 rounded-sm border border-destructive/40 bg-destructive/10 p-4 text-sm"
                    role="alert"
                >
                    <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
                    <p>
                        No Cloud backup has succeeded for{' '}
                        {status_.nightsWithoutSuccess} nights in a row. Last
                        backup: {lastBackupSummary(status_.lastBackup)}
                    </p>
                </div>
            ) : null}

            {loadError ? <Notice tone="error">{loadError}</Notice> : null}
            {actionError ? <Notice tone="error">{actionError}</Notice> : null}
            {restoreNotice}

            {newRecoveryKey ? (
                <Card>
                    <CardHeader>
                        <CardTitle>Your new Recovery Key</CardTitle>
                        <CardDescription>
                            Write it down and keep it somewhere safe. It is
                            shown only now. The old Recovery Key no longer
                            recovers Owner access.{' '}
                            {OLD_FILES_KEEP_OLD_KEY.replace(
                                'the old key',
                                'the old key or the old Recovery Key'
                            )}
                        </CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-3">
                        <p className="break-all rounded-sm border bg-muted/40 p-3 font-mono text-sm">
                            {newRecoveryKey}
                        </p>
                        <Button
                            onClick={() => setNewRecoveryKey(null)}
                            type="button"
                        >
                            I saved it
                        </Button>
                    </CardContent>
                </Card>
            ) : null}

            <Card>
                <CardHeader>
                    <CardTitle>Back up this Home</CardTitle>
                    <CardDescription>
                        A backup holds the whole Home: Devices, Rooms, History,
                        Automations, people and paired devices. It is encrypted,
                        and opens only with the Home’s Backup key or Recovery
                        Key.
                    </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                    <div className="flex flex-wrap gap-2">
                        <Button
                            disabled={
                                !actions.saveLocalBackup ||
                                busy !== null ||
                                restoring
                            }
                            onClick={() =>
                                void act('save', async () => {
                                    const saved =
                                        await saveLocalBackup(connection)
                                    saveFile(backupFileName(), saved.file)
                                    await reload()
                                })
                            }
                            type="button"
                        >
                            <FileIcon className="size-4" />
                            {busy === 'save' ? 'Saving…' : 'Save a backup file'}
                        </Button>
                        <Button
                            disabled={
                                !actions.restore || busy !== null || restoring
                            }
                            onClick={() => fileInput.current?.click()}
                            type="button"
                            variant="outline"
                        >
                            Restore from a file
                        </Button>
                        {/* Reached only through Restore from a file. */}
                        <input
                            aria-hidden
                            aria-label="Backup file to restore"
                            className="sr-only"
                            disabled={!actions.restore || restoring}
                            onChange={(event) => {
                                const file = event.target.files?.[0]
                                event.target.value = ''
                                void pickFile(file)
                            }}
                            ref={fileInput}
                            tabIndex={-1}
                            type="file"
                        />
                        <Button
                            disabled={
                                !actions.replaceRecoveryKey ||
                                busy !== null ||
                                restoring
                            }
                            onClick={() =>
                                setPending({ kind: 'replaceRecoveryKey' })
                            }
                            type="button"
                            variant="outline"
                        >
                            <KeyRoundIcon className="size-4" />
                            Replace the Recovery Key
                        </Button>
                    </div>
                    {actions.localLinkOnly ? (
                        <p className="text-muted-foreground text-xs">
                            {actions.localLinkOnly}
                        </p>
                    ) : null}
                </CardContent>
            </Card>

            <Card>
                <CardHeader>
                    <CardTitle>Cloud backup</CardTitle>
                    <CardDescription>
                        Every night the Controller uploads an encrypted backup
                        to Nemu cloud, which can’t read it.
                    </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4 text-sm">
                    <div className="flex items-center justify-between gap-4">
                        <label className="font-medium" htmlFor="cloud-backup">
                            Nightly Cloud backup
                        </label>
                        <Switch
                            aria-label="Cloud backup"
                            checked={cloudOn}
                            disabled={
                                !status_ ||
                                busy !== null ||
                                restoring ||
                                (!cloudOn && !canTurnOn)
                            }
                            id="cloud-backup"
                            onCheckedChange={(on) => {
                                if (!on) {
                                    setPending({ kind: 'cloudOff' })
                                    return
                                }
                                void act('cloud', async () => {
                                    await connection.setCloudBackup(true)
                                    await reload()
                                })
                            }}
                        />
                    </div>
                    {planState ? (
                        <p
                            className={
                                planState.kind === 'entitled'
                                    ? 'text-muted-foreground text-xs'
                                    : 'text-xs'
                            }
                        >
                            {planState.message}
                        </p>
                    ) : overview?.cloudError ? (
                        <p className="text-muted-foreground text-xs">
                            Nemu cloud couldn’t be reached, so Cloud backups
                            aren’t listed: {overview.cloudError}
                        </p>
                    ) : null}
                    <dl className="grid gap-3 sm:grid-cols-3">
                        <div>
                            <dt className="text-muted-foreground text-xs">
                                Last backup
                            </dt>
                            <dd className="mt-1">
                                {status_
                                    ? lastBackupSummary(status_.lastBackup)
                                    : '—'}
                            </dd>
                        </div>
                        <div>
                            <dt className="text-muted-foreground text-xs">
                                Kept
                            </dt>
                            <dd className="mt-1">
                                {keptCount !== null && retention
                                    ? retentionLabel(keptCount, retention)
                                    : '—'}
                            </dd>
                        </div>
                        <div>
                            <dt className="text-muted-foreground text-xs">
                                <label htmlFor="backup-time">Backup time</label>
                            </dt>
                            <dd className="mt-1 flex gap-2">
                                <Input
                                    aria-label="Backup time"
                                    className="w-28"
                                    disabled={!status_ || restoring}
                                    id="backup-time"
                                    onChange={(event) =>
                                        setBackupTime(event.target.value)
                                    }
                                    type="time"
                                    value={backupTime}
                                />
                                <Button
                                    disabled={
                                        !status_ ||
                                        busy !== null ||
                                        restoring ||
                                        !backupTime ||
                                        backupTime === status_.backupTime
                                    }
                                    onClick={() =>
                                        void act('time', async () => {
                                            await connection.setCloudBackupTime(
                                                backupTime
                                            )
                                            await reload()
                                        })
                                    }
                                    size="sm"
                                    type="button"
                                    variant="outline"
                                >
                                    Save time
                                </Button>
                            </dd>
                            {status_?.timezone ? (
                                <p className="mt-1 text-muted-foreground text-xs">
                                    In the Home timezone, {status_.timezone}
                                </p>
                            ) : null}
                        </div>
                    </dl>
                    <Button
                        disabled={
                            !cloudOn ||
                            // Nemu cloud refuses uploads without the Plan.
                            (planState !== null &&
                                planState.kind !== 'entitled') ||
                            busy !== null ||
                            restoring ||
                            status_?.running === true
                        }
                        onClick={() =>
                            void act('now', async () => {
                                await connection.backUpNow()
                                await reload()
                            })
                        }
                        type="button"
                        variant="outline"
                    >
                        <CloudIcon className="size-4" />
                        {status_?.running || busy === 'now'
                            ? 'Backing up…'
                            : 'Back up now'}
                    </Button>
                </CardContent>
            </Card>

            <Card>
                <CardHeader>
                    <CardTitle>Backups</CardTitle>
                    <CardDescription>
                        Cloud backups and the backup files Owners saved, newest
                        first. Nemu keeps only a record of each file; the file
                        is wherever it was saved.
                    </CardDescription>
                </CardHeader>
                <CardContent>
                    {overview && entries.length === 0 ? (
                        <p className="text-muted-foreground text-sm">
                            No backups yet.
                        </p>
                    ) : null}
                    {entries.length > 0 ? (
                        <ul aria-label="Backups" className="divide-y">
                            {entries.map((entry) => (
                                <BackupRow
                                    canRestore={actions.restore && !restoring}
                                    disabled={busy !== null || restoring}
                                    entry={entry}
                                    key={`${entry.kind}:${entry.id}`}
                                    onDelete={() =>
                                        setPending(
                                            entry.kind === 'local'
                                                ? { kind: 'deleteLocal', entry }
                                                : {
                                                      kind: 'deleteCloud',
                                                      entry,
                                                      last: isLastCloudBackup(
                                                          entries,
                                                          entry.id
                                                      ),
                                                  }
                                        )
                                    }
                                    onDownload={() =>
                                        void act('download', async () => {
                                            if (!cloud) return
                                            const { url } =
                                                await downloadCloudBackup({
                                                    ...cloud,
                                                    backupId: entry.id,
                                                })
                                            navigateAway(url)
                                        })
                                    }
                                    onRestore={() => void pickCloud(entry)}
                                />
                            ))}
                        </ul>
                    ) : null}
                    {actions.localLinkOnly && entries.length > 0 ? (
                        <p className="mt-3 text-muted-foreground text-xs">
                            Restoring needs the Home network.
                        </p>
                    ) : null}
                </CardContent>
            </Card>

            <AlertDialog
                onOpenChange={(open) => {
                    if (!open) closeDialog()
                }}
                open={pending !== null}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {pending ? dialogTitle(pending) : ''}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            {pending ? dialogBody(pending) : ''}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    {pending?.kind === 'restore' &&
                    (pending.needsRetirement || pending.askKey) ? (
                        <div className="space-y-3">
                            {pending.needsRetirement ? (
                                <RetirementConfirmation
                                    checked={retired}
                                    onChange={setRetired}
                                />
                            ) : null}
                            {pending.askKey ? (
                                <RecoveryKeyField
                                    onChange={setRecoveryKey}
                                    refusal={pending.keyRefusal}
                                    value={recoveryKey}
                                />
                            ) : null}
                        </div>
                    ) : null}
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            disabled={confirmBlocked}
                            onClick={(event) => {
                                event.preventDefault()
                                void confirmPending()
                            }}
                            variant={
                                pending?.kind === 'replaceRecoveryKey'
                                    ? 'default'
                                    : 'destructive'
                            }
                        >
                            {pending ? dialogAction(pending) : ''}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </Page>
    )
}

/**
 * Asks for the Recovery Key a restore may need, as Restore a Home does:
 * neither this browser nor, perhaps, the Controller holds the key the
 * backup was made under. Required once Core refused without it.
 */
function RecoveryKeyField(props: {
    value: string
    onChange: (value: string) => void
    refusal: string | null
}) {
    return (
        <div className="space-y-1 text-sm">
            {props.refusal ? (
                <p className="text-destructive text-xs" role="alert">
                    {props.refusal}
                </p>
            ) : null}
            <label
                className="block text-muted-foreground text-xs"
                htmlFor="restore-recovery-key"
            >
                Recovery Key
            </label>
            <Input
                aria-describedby="restore-recovery-key-hint"
                autoComplete="off"
                id="restore-recovery-key"
                onChange={(event) => props.onChange(event.target.value)}
                placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                value={props.value}
            />
            <span
                className="block text-muted-foreground text-xs"
                id="restore-recovery-key-hint"
            >
                This browser doesn’t hold the Backup key this backup was made
                under{props.refusal ? ', and neither does the Controller' : ''}.
                Use the Recovery Key from when it was made, or restore from the
                Nemu app on an Owner’s phone that holds that key.
            </span>
        </div>
    )
}

function dialogTitle(pending: Pending): string {
    switch (pending.kind) {
        case 'restore':
            return 'Restore this backup?'
        case 'deleteLocal':
            return 'Delete this record?'
        case 'deleteCloud':
            return pending.last
                ? 'Delete the only Cloud backup?'
                : 'Delete this Cloud backup?'
        case 'cloudOff':
            return 'Turn off Cloud backup?'
        case 'replaceRecoveryKey':
            return 'Replace the Recovery Key?'
    }
}

function dialogBody(pending: Pending): string {
    switch (pending.kind) {
        case 'restore':
            return `This replaces this Home with the backup${
                pending.source.kind === 'file'
                    ? ` in ${pending.source.name}`
                    : ` from ${formatWhen(pending.source.createdAt)}`
            }. Everything changed since then is lost. The Controller restarts, and if the restore fails it puts the current Home back.`
        case 'deleteLocal':
            return 'This removes Nemu’s record of the backup file. The file itself isn’t touched: delete it yourself wherever it was saved.'
        case 'deleteCloud':
            return pending.last
                ? 'This is the Home’s only Cloud backup. Once it is deleted there is no Cloud backup to restore until the next one runs.'
                : 'This deletes the Cloud backup from Nemu cloud. It can’t be undone.'
        case 'cloudOff':
            return 'Turning off Cloud backup deletes this Home’s Cloud backups from Nemu cloud. Download one first if you want to keep it.'
        case 'replaceRecoveryKey':
            return `A new Recovery Key is made and shown once. The old one stops recovering Owner access. ${OLD_FILES_KEEP_OLD_KEY.replace('the old key', 'the old Recovery Key or an Owner device')}`
    }
}

function dialogAction(pending: Pending): string {
    switch (pending.kind) {
        case 'restore':
            return 'Restore'
        case 'deleteLocal':
            return 'Delete record'
        case 'deleteCloud':
            return 'Delete'
        case 'cloudOff':
            return 'Turn off'
        case 'replaceRecoveryKey':
            return 'Replace'
    }
}

function BackupRow(props: {
    entry: BackupEntry
    canRestore: boolean
    disabled: boolean
    onRestore: () => void
    onDownload: () => void
    onDelete: () => void
}) {
    const { entry } = props
    return (
        <li className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 space-y-1 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">
                        {formatWhen(entry.createdAt)}
                    </span>
                    <Badge variant="outline">
                        {entry.kind === 'cloud'
                            ? 'Cloud backup'
                            : 'Saved as a file'}
                    </Badge>
                </div>
                <p className="text-muted-foreground text-xs">
                    {formatBytes(entry.bytes)} · Release {entry.platformVersion}
                    {entry.kind === 'local'
                        ? ` · saved by ${entry.savedBy}`
                        : ''}
                </p>
                {entry.needsOldKey ? (
                    <p className="text-xs">
                        Made under an older Backup key: it opens only with the
                        old key or the Recovery Key from that time.
                    </p>
                ) : null}
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
                {entry.kind === 'cloud' ? (
                    <>
                        <Button
                            disabled={!props.canRestore || props.disabled}
                            onClick={props.onRestore}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            Restore onto this controller
                        </Button>
                        <Button
                            disabled={props.disabled}
                            onClick={props.onDownload}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            <DownloadIcon className="size-4" />
                            Download
                        </Button>
                        <Button
                            disabled={props.disabled}
                            onClick={props.onDelete}
                            size="sm"
                            type="button"
                            variant="ghost"
                        >
                            Delete
                        </Button>
                    </>
                ) : (
                    <Button
                        disabled={props.disabled}
                        onClick={props.onDelete}
                        size="sm"
                        type="button"
                        variant="ghost"
                    >
                        Delete record
                    </Button>
                )}
            </div>
        </li>
    )
}

function Notice(props: { tone: 'info' | 'error'; children: ReactNode }) {
    return (
        <p
            className={
                props.tone === 'error'
                    ? 'rounded-sm border border-destructive/40 bg-destructive/10 p-3 text-sm'
                    : 'rounded-sm border border-border/80 bg-muted/30 p-3 text-sm'
            }
            role={props.tone === 'error' ? 'alert' : 'status'}
        >
            {props.children}
        </p>
    )
}

function Page(props: { children: ReactNode }) {
    return (
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 p-4 sm:p-6">
            <PageHeader
                description="Back up the whole Home, keep Cloud backups, and restore one."
                eyebrow="Home"
                title="Backups"
            />
            {props.children}
        </div>
    )
}
