'use client'

import {
    lastBackupSummary,
    useController,
    useControllerSession,
} from '@nemu/controller'
import type { CloudBackupStatus } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { Notice } from '@nemu/ui/components/notice'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'

const CLOUD_BACKUP_BANNER_POLL_MS = 15 * 60_000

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
        <Notice
            action={
                <Button asChild size="sm" variant="outline">
                    <Link href="/backups">Open Backups</Link>
                </Button>
            }
            aria-label="Cloud backup"
            description={`Last backup: ${lastBackupSummary(backup.lastBackup)}`}
            title={`No Cloud backup has succeeded for ${backup.nightsWithoutSuccess} nights in a row`}
            tone="destructive"
        />
    )
}
