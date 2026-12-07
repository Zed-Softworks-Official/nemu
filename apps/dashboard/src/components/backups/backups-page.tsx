'use client'

import { api } from '@nemu/cloud'
import type { CloudBackupApi, CloudBackupSource } from '@nemu/controller'
import { useMemo } from 'react'
import { dashboardBackupKeyStore } from '~/lib/access-client-keys'
import { useCloudBackupConvex } from '~/lib/cloud-backup-convex'
import { BackupsManager } from './backups-manager'

export const cloudBackupApi: CloudBackupApi = api.cloudBackups

export function BackupsPage() {
    const convex = useCloudBackupConvex()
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
