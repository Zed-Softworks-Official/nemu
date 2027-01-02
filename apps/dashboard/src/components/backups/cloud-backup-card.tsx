import {
    type CloudBackupPlanState,
    type CloudBackupStorage,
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
import { cn } from '@nemu/ui/lib/utils'
import { CloudIcon } from 'lucide-react'
import Link from 'next/link'
import { EditDialog } from '~/components/dashboard/edit-dialog'

export function CloudBackupCard({
    status: status_,
    planState,
    cloudError,
    keptCount,
    retention,
    storage,
    busy,
    disabled,
    stale,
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
    storage: CloudBackupStorage | null
    busy: string | null
    disabled: boolean
    stale: boolean
    onTurnOn: () => void
    onTurnOff: () => void
    onSaveTime: (time: string) => Promise<void>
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
                    Nemu’s servers, which can’t read it.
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
                            disabled ||
                            (!cloudOn && !canTurnOn)
                        }
                        id="cloud-backup"
                        onCheckedChange={(on) =>
                            on ? onTurnOn() : onTurnOff()
                        }
                    />
                </div>
                {planState?.kind === 'entitled' ? (
                    <p className="text-muted-foreground text-xs">
                        {planState.message}
                    </p>
                ) : planState ? (
                    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                        <p>{planState.message}</p>
                        <Button asChild size="sm" variant="outline">
                            <Link href="/plan">See Plans</Link>
                        </Button>
                    </div>
                ) : cloudError ? (
                    <p className="text-muted-foreground text-xs">
                        Nemu’s servers couldn’t be reached, so Cloud backups
                        aren’t listed: {cloudError}
                    </p>
                ) : null}
                {stale ? (
                    <p className="text-muted-foreground text-xs">Last known</p>
                ) : null}
                <dl
                    className={cn(
                        'grid gap-3 sm:grid-cols-3',
                        stale && 'text-muted-foreground'
                    )}
                >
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
                        {storage ? (
                            <p className="mt-1 text-muted-foreground text-xs tabular-nums">
                                {storage.label}
                            </p>
                        ) : null}
                    </div>
                    <div>
                        <dt className="text-muted-foreground text-xs">
                            Backup time
                        </dt>
                        <dd className="mt-1 flex flex-wrap items-center gap-2 tabular-nums">
                            {status_?.backupTime ?? '—'}
                            <EditDialog
                                action="Save time"
                                canSave={(time) => time !== ''}
                                description={
                                    status_?.timezone
                                        ? `The nightly Cloud backup starts at this time in the Home timezone, ${status_.timezone}.`
                                        : 'The nightly Cloud backup starts at this time in the Home timezone.'
                                }
                                failed="Couldn’t save the backup time"
                                onSave={onSaveTime}
                                saved={status_?.backupTime ?? ''}
                                title="Change backup time"
                                trigger={
                                    <Button
                                        disabled={
                                            !status_ ||
                                            busy !== null ||
                                            disabled
                                        }
                                        size="sm"
                                        type="button"
                                        variant="outline"
                                    >
                                        Change time
                                    </Button>
                                }
                            >
                                {(time, setTime, saving) => (
                                    <Input
                                        aria-label="Backup time"
                                        className="w-32"
                                        disabled={saving}
                                        onChange={(event) =>
                                            setTime(event.target.value)
                                        }
                                        type="time"
                                        value={time}
                                    />
                                )}
                            </EditDialog>
                        </dd>
                        {status_?.timezone ? (
                            <p className="mt-1 text-muted-foreground text-xs">
                                In the Home timezone, {status_.timezone}
                            </p>
                        ) : null}
                    </div>
                </dl>
                <Button
                    busy={status_?.running === true || busy === 'now'}
                    disabled={
                        !cloudOn ||
                        (planState !== null && planState.kind !== 'entitled') ||
                        busy !== null ||
                        disabled ||
                        status_?.running === true
                    }
                    onClick={onBackUpNow}
                    type="button"
                    variant="outline"
                >
                    <CloudIcon data-icon="inline-start" />
                    {status_?.running || busy === 'now'
                        ? 'Backing up…'
                        : 'Back up now'}
                </Button>
            </CardContent>
        </Card>
    )
}
