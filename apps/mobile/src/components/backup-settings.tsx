import {
    backupKeyChangedSinceSeen,
    OLD_FILES_KEEP_OLD_KEY,
    saveLocalBackup,
    useController,
} from '@nemu/controller'
import type { CloudBackupStatus } from '@nemu/protocol'
import { useCallback, useEffect, useState } from 'react'
import { View } from 'react-native'

import { useHomeSession } from '~/components/home-session'
import { OwnerOnly } from '~/components/membership-role'
import { Button } from '~/components/ui/button'
import { Text } from '~/components/ui/text'
import { shareBackupFile } from '~/lib/backup-file'
import { phoneBackupKeySeenStore } from '~/lib/backup-key-seen'
import { errorMessage, isConnected } from '~/lib/connection'

type Read =
    | { kind: 'reading' }
    | { kind: 'read'; status: CloudBackupStatus }
    | { kind: 'error'; message: string }

type Save =
    | { kind: 'idle' }
    | { kind: 'saving' }
    | { kind: 'saved' }
    | { kind: 'error'; message: string }

/**
 * Backups for Owners (NEM-464): the Last backup status, Back up now, the
 * banner after three nights without a Cloud backup, and saving a backup
 * file through the share sheet on the Home network, and, once, that the
 * Backup key changed since this phone last looked. The rest of backup
 * settings live on the dashboard's Backups page. Members see none of it.
 */
export function BackupSettings() {
    return (
        <OwnerOnly>
            <OwnerBackups />
        </OwnerOnly>
    )
}

function OwnerBackups() {
    const { activeHome } = useHomeSession()
    const { connection, status } = useController()
    const live = isConnected(status)
    const home = activeHome?.name ?? 'this Home'
    const [read, setRead] = useState<Read>({ kind: 'reading' })
    const [busy, setBusy] = useState(false)
    const [actionError, setActionError] = useState<string | null>(null)
    const [save, setSave] = useState<Save>({ kind: 'idle' })
    const [keyChanged, setKeyChanged] = useState(false)
    const controllerId = status.controllerId

    useEffect(() => {
        if (!live || !controllerId) return
        let current = true
        backupKeyChangedSinceSeen({
            connection,
            controllerId,
            store: phoneBackupKeySeenStore(),
        }).then((changed) => {
            if (current && changed) setKeyChanged(true)
        })
        return () => {
            current = false
        }
    }, [connection, controllerId, live])

    useEffect(() => {
        if (!live) return
        void status.mode
        let current = true
        connection.getCloudBackupStatus().then(
            (next) => {
                if (current) setRead({ kind: 'read', status: next })
            },
            (cause) => {
                if (current) {
                    setRead({
                        kind: 'error',
                        message: errorMessage(
                            cause,
                            'The Controller did not say how its backups are.'
                        ),
                    })
                }
            }
        )
        return () => {
            current = false
        }
    }, [connection, live, status.mode])

    const backUpNow = useCallback(async () => {
        setBusy(true)
        setActionError(null)
        try {
            setRead({ kind: 'read', status: await connection.backUpNow() })
        } catch (cause) {
            setActionError(
                errorMessage(cause, 'The Controller did not take a backup.')
            )
        } finally {
            setBusy(false)
        }
    }, [connection])

    const saveToPhone = useCallback(async () => {
        setSave({ kind: 'saving' })
        try {
            const { file, backup } = await saveLocalBackup(connection)
            const day = backup.createdAt.slice(0, 10)
            await shareBackupFile(file, `${home} ${day}.nemubackup`)
            setSave({ kind: 'saved' })
        } catch (cause) {
            setSave({
                kind: 'error',
                message: errorMessage(cause, 'The backup was not saved.'),
            })
        }
    }, [connection, home])

    return (
        <View className="gap-3">
            <Text className="font-semibold text-foreground text-lg">
                Backups
            </Text>
            {keyChanged ? (
                <View className="gap-1 rounded-sm border border-border p-3">
                    <Text className="font-medium">The Backup key changed.</Text>
                    <Text className="text-muted-foreground text-sm">
                        {OLD_FILES_KEEP_OLD_KEY}
                    </Text>
                </View>
            ) : null}
            {!live ? (
                <Text className="text-muted-foreground text-sm">
                    Connect to {home} to see its backups.
                </Text>
            ) : read.kind === 'reading' ? (
                <Text className="text-muted-foreground text-sm">
                    Reading the Last backup…
                </Text>
            ) : read.kind === 'error' ? (
                <Text accessibilityRole="alert" className="text-sm">
                    {read.message}
                </Text>
            ) : (
                <CloudBackup
                    busy={busy}
                    home={home}
                    onBackUpNow={backUpNow}
                    status={read.status}
                />
            )}
            {actionError ? (
                <Text accessibilityRole="alert" className="text-destructive">
                    {actionError}
                </Text>
            ) : null}
            {status.mode === 'lan' ? (
                <View className="flex-row">
                    <Button
                        disabled={save.kind === 'saving'}
                        onPress={saveToPhone}
                        title="Save a backup to this phone"
                        variant="outline"
                    />
                </View>
            ) : live ? (
                <Text className="text-muted-foreground text-sm">
                    Saving a backup to this phone needs the Home network.
                </Text>
            ) : null}
            {save.kind === 'saving' ? (
                <Text className="text-muted-foreground text-sm">
                    Taking a backup of {home}…
                </Text>
            ) : save.kind === 'saved' ? (
                <Text className="text-sm">Backup saved.</Text>
            ) : save.kind === 'error' ? (
                <Text accessibilityRole="alert" className="text-destructive">
                    {save.message}
                </Text>
            ) : null}
        </View>
    )
}

function CloudBackup({
    status,
    home,
    busy,
    onBackUpNow,
}: {
    status: CloudBackupStatus
    home: string
    busy: boolean
    onBackUpNow: () => void
}) {
    const last = status.lastBackup
    return (
        <View className="gap-2">
            {status.banner ? (
                <View className="gap-1 rounded-sm border border-destructive p-3">
                    <Text accessibilityRole="alert" className="font-medium">
                        {home} has gone {status.nightsWithoutSuccess} nights
                        without a Cloud backup.
                    </Text>
                </View>
            ) : null}
            {last === null ? (
                <Text className="text-sm">No Cloud backup yet.</Text>
            ) : (
                <View className="gap-0.5">
                    <Text className="text-sm">
                        Last backup {LAST_STATE[last.state]}{' '}
                        {formatWhen(last.at)}
                    </Text>
                    {last.state !== 'succeeded' && last.reason ? (
                        <Text className="text-muted-foreground text-sm">
                            {last.reason}
                        </Text>
                    ) : null}
                </View>
            )}
            {status.running ? (
                <Text className="text-muted-foreground text-sm">
                    A Cloud backup is running now.
                </Text>
            ) : null}
            {status.enabled ? (
                <View className="flex-row">
                    <Button
                        disabled={busy || status.running}
                        onPress={onBackUpNow}
                        title="Back up now"
                    />
                </View>
            ) : (
                <Text className="text-muted-foreground text-sm">
                    {status.cloud?.plan === 'community'
                        ? 'Cloud backup needs an Owner on the Supporter Plan.'
                        : 'Cloud backup is off. Turn it on from the Backups page on the dashboard.'}
                </Text>
            )}
        </View>
    )
}

const LAST_STATE: Record<
    NonNullable<CloudBackupStatus['lastBackup']>['state'],
    string
> = {
    succeeded: 'succeeded',
    failed: 'failed',
    skipped: 'was skipped',
}

function formatWhen(at: string): string {
    const date = new Date(at)
    return Number.isNaN(date.getTime()) ? at : date.toLocaleString()
}
