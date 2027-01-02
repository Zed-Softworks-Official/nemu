'use client'

import {
    type BackupKeyStore,
    backupKeyFor,
    type CloudBackupSource,
    cloudBackupKeyFor,
    failureTitle,
    NO_CLOUD_BACKUPS,
    newerReleaseToInstall,
    type OpenHomeRestoreLink,
    type OwnedHomeCloudBackups,
    type RestoreKey,
    readBackupHeader,
    restoreCopy,
    restoreHomeFromCloudBackup,
    restoreHomeOverLocalLink,
} from '@nemu/controller'
import { formatBytes } from '@nemu/controller/system'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { useEffect, useRef, useState } from 'react'
import { TryAgain } from '~/components/states'
import { readFile } from '~/lib/read-file'
import { RetirementConfirmation } from './retirement-confirmation'

type KeyLookup = { storedKey: RestoreKey | null; lookupFailed: boolean }

type Choice = { homeControllerId: string } & KeyLookup &
    ({ kind: 'file'; file: Uint8Array } | { kind: 'cloud'; backupId: string })

type Problem = { title: string; detail: string }

export type RestoreHomeProps = {
    controllerId: string
    openLink: OpenHomeRestoreLink
    cloud: CloudBackupSource | null
    backupKeyStore?: BackupKeyStore
    onRestored: (homeControllerId: string) => void
    onCancel: () => void
}

function errorText(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback
}

export function RestoreHome(props: RestoreHomeProps) {
    const { cloud, backupKeyStore } = props
    const [homes, setHomes] = useState<
        OwnedHomeCloudBackups[] | 'failed' | null
    >(null)
    const [listAttempt, setListAttempt] = useState(0)
    const [choice, setChoice] = useState<Choice | null>(null)
    const [recoveryKey, setRecoveryKey] = useState('')
    const [retired, setRetired] = useState(false)
    const [running, setRunning] = useState<string | null>(null)
    const [problem, setProblem] = useState<Problem | null>(null)
    const fileInput = useRef<HTMLInputElement>(null)
    const latestPick = useRef(0)

    useEffect(() => {
        if (!cloud) return
        let live = true
        setHomes(null)
        cloud.convex
            .query(cloud.api.listMine, {})
            .then((listed) => {
                if (live) setHomes(listed ?? [])
            })
            .catch(() => {
                if (live) setHomes('failed')
            })
        return () => {
            live = false
        }
    }, [cloud, listAttempt])

    async function lookUpKey(
        lookup: (store: BackupKeyStore) => Promise<RestoreKey | null>
    ): Promise<KeyLookup> {
        try {
            return {
                storedKey: backupKeyStore ? await lookup(backupKeyStore) : null,
                lookupFailed: false,
            }
        } catch {
            return { storedKey: null, lookupFailed: true }
        }
    }

    async function pickFile(file: File | undefined) {
        const pick = ++latestPick.current
        setProblem(null)
        setChoice((was) => (file || was?.kind === 'file' ? null : was))
        if (!file) return
        let bytes: Uint8Array
        try {
            bytes = await readFile(file)
        } catch (caught) {
            if (pick === latestPick.current) {
                setProblem({
                    title: `Couldn’t read ${file.name}`,
                    detail: errorText(caught, 'This browser gave no reason.'),
                })
            }
            return
        }
        if (pick !== latestPick.current) return
        const header = readBackupHeader(bytes)
        if (!header) {
            setProblem({
                title: 'That file isn’t a Nemu Home backup',
                detail: 'Choose a file that Nemu saved as a backup.',
            })
            return
        }
        const key = await lookUpKey((store) => backupKeyFor(bytes, store))
        if (pick !== latestPick.current) return
        setChoice({
            kind: 'file',
            file: bytes,
            homeControllerId: header.controllerId,
            ...key,
        })
    }

    async function pickCloud(
        home: OwnedHomeCloudBackups,
        backup: OwnedHomeCloudBackups['backups'][number]
    ) {
        const pick = ++latestPick.current
        setProblem(null)
        if (fileInput.current) fileInput.current.value = ''
        const key = await lookUpKey((store) =>
            cloudBackupKeyFor(
                {
                    controllerId: home.controllerId,
                    keyGeneration: backup.keyGeneration,
                },
                store
            )
        )
        if (pick !== latestPick.current) return
        setChoice({
            kind: 'cloud',
            backupId: backup.backupId,
            homeControllerId: home.controllerId,
            ...key,
        })
    }

    async function restore() {
        if (!choice) return
        const key: RestoreKey | null =
            choice.storedKey ??
            (recoveryKey.trim() ? { recoveryKey: recoveryKey.trim() } : null)
        setProblem(null)
        setRunning(
            choice.kind === 'file'
                ? 'Sending the backup to the Controller…'
                : restoreCopy.downloading('The Controller')
        )
        const onStarted = () =>
            setRunning(
                'The Controller restarts, so this can take a few minutes.'
            )
        try {
            const result =
                choice.kind === 'file'
                    ? await restoreHomeOverLocalLink({
                          controllerId: props.controllerId,
                          openLink: props.openLink,
                          file: choice.file,
                          key,
                          previousControllerRetired: true,
                          onStarted,
                      })
                    : cloud
                      ? await restoreHomeFromCloudBackup({
                            ...cloud,
                            controllerId: props.controllerId,
                            openLink: props.openLink,
                            backupId: choice.backupId,
                            homeControllerId: choice.homeControllerId,
                            key,
                            previousControllerRetired: true,
                            onStarted,
                        })
                      : null
            if (!result) throw new Error('Nemu’s servers are not available')
            if (result.state === 'restored') {
                props.onRestored(choice.homeControllerId)
                return
            }
            setProblem({
                title: failureTitle.restoreBackup,
                detail: result.platformVersion
                    ? restoreCopy.newerRelease(
                          result.platformVersion,
                          'this Controller'
                      )
                    : result.message,
            })
        } catch (caught) {
            const release = newerReleaseToInstall(caught)
            setProblem({
                title: failureTitle.restoreBackup,
                detail: release
                    ? restoreCopy.newerRelease(release, 'this Controller')
                    : errorText(caught, 'The Controller gave no reason.'),
            })
        } finally {
            setRunning(null)
        }
    }

    const needsRecoveryKey = choice !== null && choice.storedKey === null
    const canRestore =
        choice !== null &&
        retired &&
        (!needsRecoveryKey || recoveryKey.trim() !== '') &&
        running === null
    const cloudBackups =
        homes === null || homes === 'failed'
            ? []
            : homes.flatMap((home) =>
                  home.backups.map((backup) => ({ home, backup }))
              )

    return (
        <Card>
            <CardHeader>
                <CardTitle>Restore a Home</CardTitle>
                <CardDescription className="leading-relaxed">
                    Instead of a new Home, give this Controller a Home from a
                    backup: its Devices, Rooms, History, Automations and people
                    come back.
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                <label className="block space-y-1">
                    <span className="text-muted-foreground text-xs">
                        From a backup file
                    </span>
                    <input
                        accept=".nemubackup,application/octet-stream"
                        aria-label="Backup file"
                        className="block w-full text-xs"
                        disabled={running !== null}
                        onChange={(event) =>
                            void pickFile(event.target.files?.[0])
                        }
                        ref={fileInput}
                        type="file"
                    />
                </label>

                {cloud ? (
                    <fieldset className="space-y-2">
                        <legend className="text-muted-foreground text-xs">
                            Or from a Cloud backup
                        </legend>
                        {homes === null ? (
                            <p className="text-muted-foreground text-xs">
                                Looking for your Cloud backups…
                            </p>
                        ) : homes === 'failed' ? (
                            <Notice
                                action={
                                    <TryAgain
                                        onClick={() =>
                                            setListAttempt((was) => was + 1)
                                        }
                                    />
                                }
                                description="You can still restore from a backup file."
                                title={failureTitle.listCloudBackups}
                                tone="destructive"
                            />
                        ) : cloudBackups.length === 0 ? (
                            <p className="text-muted-foreground text-xs">
                                {NO_CLOUD_BACKUPS}.
                            </p>
                        ) : (
                            cloudBackups.map(({ home, backup }) => (
                                <label
                                    className="flex items-center gap-2"
                                    key={backup.backupId}
                                >
                                    <input
                                        checked={
                                            choice?.kind === 'cloud' &&
                                            choice.backupId === backup.backupId
                                        }
                                        className="accent-primary"
                                        disabled={running !== null}
                                        name="cloud-backup"
                                        onChange={() =>
                                            void pickCloud(home, backup)
                                        }
                                        type="radio"
                                    />
                                    <span>
                                        {home.name} ·{' '}
                                        {new Date(
                                            backup.createdAt
                                        ).toLocaleString()}{' '}
                                        · {formatBytes(backup.bytes)}
                                    </span>
                                </label>
                            ))
                        )}
                    </fieldset>
                ) : null}

                {choice ? (
                    <div className="space-y-3">
                        {choice.storedKey ? (
                            <p className="text-muted-foreground text-xs">
                                This browser holds the key that opens this
                                backup.
                            </p>
                        ) : (
                            <div className="space-y-1">
                                {choice.lookupFailed ? (
                                    <Notice
                                        className="mb-3"
                                        description="Enter the Recovery Key, or choose the backup again."
                                        title="Couldn’t look up this browser’s key for the backup"
                                        tone="destructive"
                                    />
                                ) : null}
                                <label
                                    className="block text-muted-foreground text-xs"
                                    htmlFor="restore-home-recovery-key"
                                >
                                    Recovery Key
                                </label>
                                <Input
                                    autoComplete="off"
                                    disabled={running !== null}
                                    id="restore-home-recovery-key"
                                    onChange={(event) =>
                                        setRecoveryKey(event.target.value)
                                    }
                                    placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                                    value={recoveryKey}
                                />
                                <span className="block text-muted-foreground text-xs">
                                    {choice.lookupFailed
                                        ? null
                                        : `${restoreCopy.keyMissing('browser')} `}
                                    Use the Recovery Key from when it was made,
                                    or restore from the Nemu app on an Owner’s
                                    phone.
                                </span>
                            </div>
                        )}
                        <RetirementConfirmation
                            checked={retired}
                            onChange={setRetired}
                        />
                    </div>
                ) : null}

                {running ? (
                    <Notice
                        busy
                        description={running}
                        title="Restoring the Home…"
                    />
                ) : null}
                {problem ? (
                    <Notice
                        description={problem.detail}
                        title={problem.title}
                        tone="destructive"
                    />
                ) : null}

                <div className="flex gap-2">
                    <Button
                        busy={running !== null}
                        disabled={!canRestore}
                        onClick={() => void restore()}
                        type="button"
                    >
                        {running ? 'Restoring…' : 'Restore this Home'}
                    </Button>
                    <Button
                        disabled={running !== null}
                        onClick={props.onCancel}
                        type="button"
                        variant="ghost"
                    >
                        Back
                    </Button>
                </div>
            </CardContent>
        </Card>
    )
}
