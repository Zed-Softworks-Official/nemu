import type { BackupEntry } from '@nemu/controller'
import { formatBytes } from '@nemu/controller/system'
import { Button } from '@nemu/ui/components/button'
import { DownloadIcon } from 'lucide-react'
import { formatWhen } from './backup-format'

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
                <p className="font-medium">{formatWhen(entry.createdAt)}</p>
                <p className="text-muted-foreground text-xs">
                    {entry.kind === 'cloud'
                        ? 'Cloud backup'
                        : 'Saved as a file'}{' '}
                    · {formatBytes(entry.bytes)} · Release{' '}
                    {entry.platformVersion}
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
                            Restore onto this Controller
                        </Button>
                        <Button
                            disabled={props.disabled}
                            onClick={props.onDownload}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            <DownloadIcon data-icon="inline-start" />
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
