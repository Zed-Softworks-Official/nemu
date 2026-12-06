import type { BackupEntry } from '@nemu/controller'
import { Badge } from '@nemu/ui/components/badge'
import { Button } from '@nemu/ui/components/button'
import { DownloadIcon } from 'lucide-react'
import { formatBytes, formatWhen } from './backup-format'

/** One backup in the Backups list, with the actions an Owner can take. */
export function BackupRow(props: {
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
