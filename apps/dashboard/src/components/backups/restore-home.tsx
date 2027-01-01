'use client'

import {
    type BackupKeyStore,
    backupKeyFor,
    type CloudBackupSource,
    cloudBackupKeyFor,
    newerReleaseToInstall,
    type OpenHomeRestoreLink,
    type OwnedHomeCloudBackups,
    type RestoreKey,
    readBackupHeader,
    restoreHomeFromCloudBackup,
    restoreHomeOverLocalLink,
} from '@nemu/controller'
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
import { LoaderCircleIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { readFile } from '~/lib/read-file'
import { formatBytes } from './backup-format'
import { RetirementConfirmation } from './retirement-confirmation'

type Choice =
    | {
          kind: 'file'
          file: Uint8Array
          name: string
          homeControllerId: string
          storedKey: RestoreKey | null
      }
    | {
          kind: 'cloud'
          backupId: string
          homeControllerId: string
          keyGeneration: number
          storedKey: RestoreKey | null
      }

export type RestoreHomeProps = {
    controllerId: string
    openLink: OpenHomeRestoreLink
    cloud: CloudBackupSource | null
    backupKeyStore?: BackupKeyStore
    onRestored: (homeControllerId: string) => void
    onCancel: () => void
}

function errorText(error: unknown): string {
    return error instanceof Error && error.message
        ? error.message
        : 'Couldn’t restore the Home.'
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
    const [error, setError] = useState<string | null>(null)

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

    async function pickFile(file: File | undefined) {
        setError(null)
        if (!file) return
        const bytes = await readFile(file)
        const header = readBackupHeader(bytes)
        if (!header) {
            setChoice(null)
            setError('That file isn’t a Nemu Home backup.')
            return
        }
        setChoice({
            kind: 'file',
            file: bytes,
            name: file.name,
            homeControllerId: header.controllerId,
            storedKey: backupKeyStore
                ? await backupKeyFor(bytes, backupKeyStore)
                : null,
        })
    }

    async function pickCloud(
        home: OwnedHomeCloudBackups,
        backup: OwnedHomeCloudBackups['backups'][number]
    ) {
        setError(null)
        const source = {
            controllerId: home.controllerId,
            keyGeneration: backup.keyGeneration,
        }
        setChoice({
            kind: 'cloud',
            backupId: backup.backupId,
            homeControllerId: home.controllerId,
            keyGeneration: backup.keyGeneration,
            storedKey: backupKeyStore
                ? await cloudBackupKeyFor(source, backupKeyStore)
                : null,
        })
    }

    async function restore() {
        if (!choice) return
        const key: RestoreKey | null =
            choice.storedKey ??
            (recoveryKey.trim() ? { recoveryKey: recoveryKey.trim() } : null)
        setError(null)
        setRunning(
            choice.kind === 'file'
                ? 'Sending the backup to the Controller…'
                : 'The Controller is downloading the Cloud backup…'
        )
        const onStarted = () =>
            setRunning(
                'Restoring the Home. The Controller restarts; this can take a few minutes.'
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
            if (!result) throw new Error('Nemu cloud is not available')
            if (result.state === 'restored') {
                props.onRestored(choice.homeControllerId)
                return
            }
            setError(
                result.platformVersion
                    ? `This backup comes from Release ${result.platformVersion}, newer than this Controller runs. Update the Controller to that Release, then restore again.`
                    : `The restore failed: ${result.message}`
            )
        } catch (caught) {
            const release = newerReleaseToInstall(caught)
            setError(
                release
                    ? `This backup comes from Release ${release}, newer than this Controller runs. Update the Controller to that Release, then restore again.`
                    : errorText(caught)
            )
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
                                    <Button
                                        onClick={() =>
                                            setListAttempt((was) => was + 1)
                                        }
                                        size="sm"
                                        type="button"
                                        variant="outline"
                                    >
                                        Try again
                                    </Button>
                                }
                                description="You can still restore from a backup file."
                                title="Couldn’t list your Cloud backups"
                                tone="destructive"
                            />
                        ) : cloudBackups.length === 0 ? (
                            <p className="text-muted-foreground text-xs">
                                None of your Homes has a Cloud backup.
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
                                    This browser doesn’t hold the key for this
                                    backup. Use the Recovery Key from when it
                                    was made, or restore from the Nemu app on an
                                    Owner’s phone.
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
                    <output className="block text-xs">{running}</output>
                ) : null}
                {error ? (
                    <p className="text-destructive text-xs" role="alert">
                        {error}
                    </p>
                ) : null}

                <div className="flex gap-2">
                    <Button
                        disabled={!canRestore}
                        onClick={() => void restore()}
                        type="button"
                    >
                        {running ? (
                            <>
                                <LoaderCircleIcon
                                    className="animate-spin"
                                    data-icon="inline-start"
                                />
                                Restoring…
                            </>
                        ) : (
                            'Restore this Home'
                        )}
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
