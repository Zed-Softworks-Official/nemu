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
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { FileIcon, KeyRoundIcon, TriangleAlertIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { navigateAway } from '~/lib/navigate-away'
import { readFile } from '~/lib/read-file'
import { saveFile } from '~/lib/save-file'
import {
    describeDialog,
    type Pending,
    RecoveryKeyField,
    type RestoreRequest,
} from './backup-dialog'
import { Notice, Page } from './backup-page-parts'
import { BackupRow } from './backup-row'
import { CloudBackupCard } from './cloud-backup-card'
import { RetirementConfirmation } from './retirement-confirmation'

type RestoreState =
    | { kind: 'idle' }
    | { kind: 'running'; message: string }
    | { kind: 'done'; tone: 'ok' | 'error'; message: string }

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

    async function runRestore(request: RestoreRequest) {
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

    const dialog = pending ? describeDialog(pending) : null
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

            <CloudBackupCard
                backupTime={backupTime}
                busy={busy}
                cloudError={overview?.cloudError ?? null}
                keptCount={keptCount}
                onBackUpNow={() =>
                    void act('now', async () => {
                        await connection.backUpNow()
                        await reload()
                    })
                }
                onSaveTime={() =>
                    void act('time', async () => {
                        await connection.setCloudBackupTime(backupTime)
                        await reload()
                    })
                }
                onTurnOff={() => setPending({ kind: 'cloudOff' })}
                onTurnOn={() =>
                    void act('cloud', async () => {
                        await connection.setCloudBackup(true)
                        await reload()
                    })
                }
                planState={planState}
                restoring={restoring}
                retention={retention}
                setBackupTime={setBackupTime}
                status={status_}
            />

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
                            {dialog?.title ?? ''}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            {dialog?.body ?? ''}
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
                            {dialog?.action ?? ''}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </Page>
    )
}
