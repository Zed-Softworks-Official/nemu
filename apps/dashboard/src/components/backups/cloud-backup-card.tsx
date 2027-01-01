import {
    type CloudBackupPlanState,
    lastBackupSummary,
    retentionLabel,
} from '@nemu/controller'
import type { CloudBackupStatus } from '@nemu/protocol'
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
import { CloudIcon, LoaderCircleIcon } from 'lucide-react'

export function CloudBackupCard({
    status: status_,
    planState,
    cloudError,
    keptCount,
    retention,
    backupTime,
    setBackupTime,
    busy,
    restoring,
    onTurnOn,
    onTurnOff,
    onSaveTime,
    onBackUpNow,
}: {
    status: CloudBackupStatus | null
    planState: CloudBackupPlanState | null
    cloudError: string | null
    keptCount: number | null
    retention: number | null
    backupTime: string
    setBackupTime: (time: string) => void
    busy: string | null
    restoring: boolean
    onTurnOn: () => void
    onTurnOff: () => void
    onSaveTime: () => void
    onBackUpNow: () => void
}) {
    const cloudOn = status_?.enabled ?? false
    const canTurnOn = planState?.kind === 'entitled'
    return (
        <Card>
            <CardHeader>
                <CardTitle>Cloud backup</CardTitle>
                <CardDescription>
                    Every night the Controller uploads an encrypted backup to
                    Nemu cloud, which can’t read it.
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
                        onCheckedChange={(on) =>
                            on ? onTurnOn() : onTurnOff()
                        }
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
                ) : cloudError ? (
                    <p className="text-muted-foreground text-xs">
                        Nemu cloud couldn’t be reached, so Cloud backups aren’t
                        listed: {cloudError}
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
                        <dt className="text-muted-foreground text-xs">Kept</dt>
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
                                onClick={onSaveTime}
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
                        (planState !== null && planState.kind !== 'entitled') ||
                        busy !== null ||
                        restoring ||
                        status_?.running === true
                    }
                    onClick={onBackUpNow}
                    type="button"
                    variant="outline"
                >
                    {status_?.running || busy === 'now' ? (
                        <>
                            <LoaderCircleIcon
                                className="animate-spin"
                                data-icon="inline-start"
                            />
                            Backing up…
                        </>
                    ) : (
                        <>
                            <CloudIcon data-icon="inline-start" />
                            Back up now
                        </>
                    )}
                </Button>
            </CardContent>
        </Card>
    )
}
