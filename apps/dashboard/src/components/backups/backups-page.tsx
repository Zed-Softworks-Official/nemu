'use client'

import { api } from '@nemu/cloud'
import type { CloudBackupApi, CloudBackupSource } from '@nemu/controller'
import { useMemo } from 'react'
import { dashboardBackupKeyStore } from '~/lib/access-client-keys'
import { useCloudBackupConvex } from '~/lib/cloud-backup-convex'
import { BackupsManager } from './backups-manager'

/** The Convex functions behind Cloud backup, as the controller package types them. */
export const cloudBackupApi: CloudBackupApi = api.cloudBackups

/** The Backups page with the Cloud backup Convex client and Backup keys. */
export function BackupsPage() {
    const convex = useCloudBackupConvex()
    // Null while the Cloud backup client signs in; the page lists again then.
    const cloud = useMemo<CloudBackupSource | null>(
        () => (convex ? { convex, api: cloudBackupApi } : null),
        [convex]
    )
    return (
        <BackupsManager
            backupKeyStore={dashboardBackupKeyStore}
            cloud={cloud}
        />
    )
}
