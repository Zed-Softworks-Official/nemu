import {
    BACKUP_KEY_CHANGED,
    backupKeyChangedSinceSeen,
    CLOUD_BACKUP_NEEDS_PLAN,
    cloudBackupNotices,
    cloudBackupStorage,
    failureTitle,
    lastBackupSummary,
    STALE_VALUES,
    saveLocalBackup,
    unreachableDetail,
    useController,
} from '@nemu/controller'
import type { CloudBackupStatus } from '@nemu/protocol'
import { cn } from '@nemu/ui/lib/utils'
import { KeyRound } from 'lucide-react-native'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, View } from 'react-native'

import { useHomeSession } from '~/components/home-session'
import { useLastKnownRole } from '~/components/membership-role'
import { RetryButton } from '~/components/retry-button'
import { Button } from '~/components/ui/button'
import { Empty } from '~/components/ui/empty'
import { Notice } from '~/components/ui/notice'
import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'
import { shareBackupFile } from '~/lib/backup-file'
import { phoneBackupKeySeenStore } from '~/lib/backup-key-seen'
import { errorMessage, isConnected } from '~/lib/connection'

type Save =
    | { kind: 'idle' }
    | { kind: 'saving' }
    | { kind: 'saved' }
    | { kind: 'error'; message: string }

export function BackupSettings() {
    return useLastKnownRole() === 'owner' ? <OwnerBackups /> : null
}

function OwnerBackups() {
    const { activeHome } = useHomeSession()
    const { connection, status } = useController()
    const live = isConnected(status)
    const home = activeHome?.name ?? 'this Home'
    const [cloud, setCloud] = useState<CloudBackupStatus | null>(null)
    const [readError, setReadError] = useState<string | null>(null)
    const latestRead = useRef(0)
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

    const readBackups = useCallback(async () => {
        latestRead.current += 1
        const own = latestRead.current
        try {
            const next = await connection.getCloudBackupStatus()
            if (own !== latestRead.current) return
            setCloud(next)
            setReadError(null)
        } catch (cause) {
            if (own !== latestRead.current) return
            setReadError(
                errorMessage(
                    cause,
                    'The Controller did not say how its backups are.'
                )
            )
        }
    }, [connection])

    useEffect(() => {
        if (!live) return
        void status.mode
        setReadError(null)
        void readBackups()
        return () => {
            latestRead.current += 1
        }
    }, [live, readBackups, status.mode])

    const backUpNow = useCallback(async () => {
        setBusy(true)
        setActionError(null)
        try {
            const next = await connection.backUpNow()
            latestRead.current += 1
            setCloud(next)
            setReadError(null)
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
                    description={BACKUP_KEY_CHANGED.description}
                    icon={KeyRound}
                    title={BACKUP_KEY_CHANGED.title}
                />
            ) : null}
            {cloud && live && readError !== null ? (
                <Notice
                    description={`${STALE_VALUES} ${readError}`}
                    title={failureTitle.refreshBackups}
                    tone="destructive"
                >
                    <RetryButton onRetry={readBackups} />
                </Notice>
            ) : null}
            {cloud ? (
                <CloudBackup
                    busy={busy}
                    current={live && readError === null}
                    onBackUpNow={backUpNow}
                    status={cloud}
                />
            ) : !live ? (
                <Text className="text-muted-foreground text-sm">
                    {unreachableDetail.nothingLoaded('Backups')}
                </Text>
            ) : readError !== null ? (
                <Empty
                    description={readError}
                    failed
                    title={failureTitle.loadBackups}
                >
                    <RetryButton onRetry={readBackups} />
                </Empty>
            ) : (
                <ActivityIndicator
                    accessibilityLabel="Reading the Last backup…"
                    color={colors.primary}
                />
            )}
            {actionError ? (
                <Notice
                    description={actionError}
                    title={failureTitle.takeCloudBackup}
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
                    title={failureTitle.saveBackup}
                    tone="destructive"
                />
            ) : null}
        </View>
    )
}

function CloudBackup({
    status,
    current,
    busy,
    onBackUpNow,
}: {
    status: CloudBackupStatus
    current: boolean
    busy: boolean
    onBackUpNow: () => void
}) {
    const storage = cloudBackupStorage(status.cloud)
    return (
        <View className="gap-2">
            {cloudBackupNotices(status, storage).map((notice) => (
                <Notice key={notice.title} {...notice} />
            ))}
            <Text
                className={cn('text-sm', !current && 'text-muted-foreground')}
            >
                Last backup: {lastBackupSummary(status.lastBackup)}
            </Text>
            {storage ? (
                <Text className="text-muted-foreground text-sm tabular-nums">
                    Cloud backup storage: {storage.label}
                </Text>
            ) : null}
            {status.running ? (
                <Text className="text-muted-foreground text-sm">
                    A Cloud backup is running now.
                </Text>
            ) : null}
            {status.enabled ? (
                <View className="flex-row">
                    <Button
                        busy={busy}
                        disabled={!current || busy || status.running}
                        onPress={onBackUpNow}
                        title={busy ? 'Backing up…' : 'Back up now'}
                        variant="outline"
                    />
                </View>
            ) : (
                <Text className="text-muted-foreground text-sm">
                    {status.cloud?.plan === 'community'
                        ? CLOUD_BACKUP_NEEDS_PLAN
                        : 'Cloud backup is off. Turn it on from the Backups page on the dashboard.'}
                </Text>
            )}
        </View>
    )
}
