import {
    backupKeyChangedSinceSeen,
    OLD_FILES_KEEP_OLD_KEY,
    saveLocalBackup,
    useController,
} from '@nemu/controller'
import type { CloudBackupStatus } from '@nemu/protocol'
import { KeyRound, TriangleAlert } from 'lucide-react-native'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import { useHomeSession } from '~/components/home-session'
import { OwnerOnly } from '~/components/membership-role'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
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
    const [attempt, setAttempt] = useState(0)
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
        void attempt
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
    }, [attempt, connection, live, status.mode])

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
                message: errorMessage(cause, ''),
            })
        }
    }, [connection, home])

    return (
        <View className="gap-3">
            <Text
                accessibilityRole="header"
                className="font-medium text-foreground text-lg"
            >
                Backups
            </Text>
            {keyChanged ? (
                <Notice
                    description={OLD_FILES_KEEP_OLD_KEY}
                    icon={KeyRound}
                    title="The Backup key changed"
                />
            ) : null}
            {!live ? (
                <Text className="text-muted-foreground text-sm">
                    Connect to {home} to see its backups.
                </Text>
            ) : read.kind === 'reading' ? (
                <ActivityIndicator
                    accessibilityLabel="Reading the Last backup…"
                    color={colors.primary}
                />
            ) : read.kind === 'error' ? (
                <View accessibilityRole="alert">
                    <Empty
                        description={read.message}
                        icon={TriangleAlert}
                        title="Couldn’t load the backups"
                    >
                        <Button
                            onPress={() => {
                                setRead({ kind: 'reading' })
                                setAttempt((was) => was + 1)
                            }}
                            title="Try again"
                            variant="outline"
                        />
                    </Empty>
                </View>
            ) : (
                <CloudBackup
                    busy={busy}
                    onBackUpNow={backUpNow}
                    status={read.status}
                />
            )}
            {actionError ? (
                <Notice
                    description={actionError}
                    title="Couldn’t take a Cloud backup"
                    tone="destructive"
                />
            ) : null}
            {status.mode === 'lan' ? (
                <View className="flex-row">
                    <Button
                        busy={save.kind === 'saving'}
                        disabled={save.kind === 'saving'}
                        onPress={saveToPhone}
                        title={
                            save.kind === 'saving'
                                ? 'Saving…'
                                : 'Save a backup to this phone'
                        }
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
                <Notice
                    description={save.message}
                    title="Couldn’t save the backup"
                    tone="destructive"
                />
            ) : null}
        </View>
    )
}

function CloudBackup({
    status,
    busy,
    onBackUpNow,
}: {
    status: CloudBackupStatus
    busy: boolean
    onBackUpNow: () => void
}) {
    const last = status.lastBackup
    return (
        <View className="gap-2">
            {status.banner ? (
                <Notice
                    title={`No Cloud backup has succeeded for ${status.nightsWithoutSuccess} nights in a row`}
                    tone="destructive"
                />
            ) : null}
            {last === null ? (
                <Text className="text-sm">No Cloud backup yet.</Text>
            ) : (
                <View className="gap-1">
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
                        busy={busy}
                        disabled={busy || status.running}
                        onPress={onBackUpNow}
                        title={busy ? 'Backing up…' : 'Back up now'}
                        variant="outline"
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
