'use client'

import {
    lastBackupSummary,
    useController,
    useControllerSession,
} from '@nemu/controller'
import type { CloudBackupStatus } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { TriangleAlertIcon } from 'lucide-react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'

/** Cloud backup's status is read again this often. */
const CLOUD_BACKUP_BANNER_POLL_MS = 15 * 60_000

/**
 * Tells Owners, on every dashboard page, once 3 nights in a row went by
 * without a Cloud backup (NEM-462). The Backups page shows its own.
 * Members never see it: Core refuses them backup status.
 */
export function CloudBackupBanner() {
    const { connection, status } = useController()
    const session = useControllerSession()
    const pathname = usePathname()
    const isOwner = session?.role === 'owner'
    const connected = status.mode === 'lan' || status.mode === 'relay'
    const [backup, setBackup] = useState<CloudBackupStatus | null>(null)

    useEffect(() => {
        if (!isOwner || !connected) {
            setBackup(null)
            return
        }
        let live = true
        const read = () =>
            connection.getCloudBackupStatus().then(
                (next) => {
                    if (live) setBackup(next)
                },
                () => {
                    if (live) setBackup(null)
                }
            )
        void read()
        const timer = setInterval(read, CLOUD_BACKUP_BANNER_POLL_MS)
        return () => {
            live = false
            clearInterval(timer)
        }
    }, [connection, connected, isOwner])

    if (!isOwner || !backup?.banner || pathname === '/backups') return null
    return (
        <div
            aria-label="Cloud backup"
            className="mx-auto mb-5 flex w-full max-w-7xl items-start gap-3 rounded-sm border border-destructive/40 bg-destructive/10 p-4 text-sm"
            role="alert"
        >
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
            <p className="flex-1">
                No Cloud backup has succeeded for {backup.nightsWithoutSuccess}{' '}
                nights in a row. Last backup:{' '}
                {lastBackupSummary(backup.lastBackup)}
            </p>
            <Button asChild size="sm" variant="outline">
                <Link href="/backups">Open Backups</Link>
            </Button>
        </div>
    )
}
