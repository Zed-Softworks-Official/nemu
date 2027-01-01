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
import { Notice } from '@nemu/ui/components/notice'
import { Skeleton } from '@nemu/ui/components/skeleton'
import {
    CircleCheckIcon,
    FileIcon,
    KeyRoundIcon,
    LoaderCircleIcon,
} from 'lucide-react'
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
import { BackupsPageFrame } from './backup-page-parts'
import { BackupRow } from './backup-row'
import { CloudBackupCard } from './cloud-backup-card'
import { RetirementConfirmation } from './retirement-confirmation'

type RestoreResult = {
    tone: 'ok' | 'error'
    title: string
    message?: string
}

type RestoreState =
    | { kind: 'idle' }
    | { kind: 'running'; message: string }
    | ({ kind: 'done' } & RestoreResult)

function errorText(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback
}

const RESTORED = 'The Home was restored'

const ACT_FAILED = {
    save: 'Couldn’t save a backup file',
    delete: 'Couldn’t delete the backup',
    download: 'Couldn’t download the backup',
    now: 'Couldn’t back up the Home',
    time: 'Couldn’t save the backup time',
    cloud: 'Couldn’t change Cloud backup',
    recoveryKey: 'Couldn’t replace the Recovery Key',
}

type Act = keyof typeof ACT_FAILED

function backupFileName(now = new Date()): string {
    return `nemu-home-${now.toISOString().slice(0, 16).replace(':', '-')}.nemubackup`
}

function restoreOutcomeMessage(
    outcome: Exclude<RestoreOutcome, { state: 'running' }>
): RestoreResult {
    if (outcome.state === 'restored') {
        return {
            tone: 'ok',
            title: RESTORED,
            message: outcome.migrated
                ? `The backup came from Release ${outcome.platformVersion} and was brought up to date.`
                : undefined,
        }
    }
    if (outcome.platformVersion) {
        return {
            tone: 'error',
            title: 'Couldn’t restore this backup',
            message: `This backup comes from Release ${outcome.platformVersion}, newer than this Controller runs. Install that Release from Settings, then restore again. The Home was left as it was.`,
        }
    }
    return {
        tone: 'error',
        title: 'Couldn’t restore this backup',
        message: `The Home was put back as it was: ${outcome.message}`,
    }
}

export type BackupsManagerProps = {
    cloud: CloudBackupSource | null
    backupKeyStore?: BackupKeyStore
}

export function BackupsManager({ cloud, backupKeyStore }: BackupsManagerProps) {
    const { connection, status } = useController()
    const session = useControllerSession()
    const isOwner = session?.role === 'owner'
    const connected = status.mode === 'lan' || status.mode === 'relay'
    const controllerId = status.controllerId ?? null
    const actions = backupActionsOver(status.mode)

    const [overview, setOverview] = useState<BackupsOverview | null>(null)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [actionError, setActionError] = useState<{
        title: string
        message?: string
    } | null>(null)
    const [busy, setBusy] = useState<Act | null>(null)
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
            setLoadError(errorText(error, 'The Controller didn’t answer.'))
        }
    }, [cloud, connection, controllerId])

    useEffect(() => {
        if (!isOwner || !connected || restoring) return
        void reload()
    }, [isOwner, connected, restoring, reload])

    async function act(name: Act, run: () => Promise<void>) {
        setBusy(name)
        setActionError(null)
        try {
            await run()
        } catch (error) {
            setActionError({
                title: ACT_FAILED[name],
                message: error instanceof Error ? error.message : undefined,
            })
        } finally {
            setBusy(null)
        }
    }

    const restoreNotice =
        restore.kind === 'running' ? (
            <Notice
                className="[&_svg]:animate-spin"
                description={restore.message}
                icon={LoaderCircleIcon}
                title="Restoring the Home…"
            />
        ) : restore.kind === 'done' ? (
            restore.tone === 'ok' ? (
                <Notice
                    description={restore.message}
                    icon={CircleCheckIcon}
                    title={restore.title}
                />
            ) : (
                <Notice
                    description={restore.message}
                    title={restore.title}
                    tone="destructive"
                />
            )
        ) : null

    if (!session) {
        return (
            <BackupsPageFrame>
                {restoreNotice}
                {connected ? (
                    <Skeleton className="h-40 w-full" />
                ) : (
                    <p className="text-muted-foreground text-sm">
                        Connect to the Home to see its backups.
                    </p>
                )}
            </BackupsPageFrame>
        )
    }
    if (!isOwner) {
        return (
            <BackupsPageFrame>
                <p className="text-muted-foreground text-sm">
                    Backups are for the Home’s Owners.
                </p>
            </BackupsPageFrame>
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
                    'The Controller restarts, so the Home is unavailable for a few minutes.',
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
                    title: RESTORED,
                    message: PAIR_AGAIN_AFTER_RESTORE,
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
                title: 'Couldn’t restore this backup',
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
        <BackupsPageFrame>
            {status_?.banner ? (
                <Notice
                    aria-label="Cloud backup"
                    description={`Last backup: ${lastBackupSummary(status_.lastBackup)}`}
                    title={`No Cloud backup has succeeded for ${status_.nightsWithoutSuccess} nights in a row`}
                    tone="destructive"
                />
            ) : null}

            {loadError ? (
                <Notice
                    action={
                        <Button
                            onClick={() => void reload()}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            Try again
                        </Button>
                    }
                    description={loadError}
                    title="Couldn’t load the backups"
                    tone="destructive"
                />
            ) : null}
            {actionError ? (
                <Notice
                    description={actionError.message}
                    title={actionError.title}
                    tone="destructive"
                />
            ) : null}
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
                        Automations, people and Access Clients. It is encrypted,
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
                            {busy === 'save' ? (
                                <LoaderCircleIcon
                                    className="animate-spin"
                                    data-icon="inline-start"
                                />
                            ) : (
                                <FileIcon data-icon="inline-start" />
                            )}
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
                            <KeyRoundIcon data-icon="inline-start" />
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
                    {overview || loadError ? null : (
                        <div className="space-y-3">
                            <Skeleton className="h-12 w-full" />
                            <Skeleton className="h-12 w-full" />
                        </div>
                    )}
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
        </BackupsPageFrame>
    )
}
