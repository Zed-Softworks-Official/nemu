import type { ReleaseChannel } from '@nemu/protocol'

/** Production Convex, every Home's own registration (ADR-0045). */
export const PRODUCTION_CONVEX_URL = 'https://veracious-goat-294.convex.cloud'

/**
 * The Convex deployment that holds this dashboard's Homes' Cloud backups.
 * Core uploads Cloud backups only to the Home's own Convex, production,
 * never the Canary Convex (ADR-0045), so the Canary dashboard reads, downloads,
 * deletes and restores them there. The Stable dashboard uses its own.
 */
export function cloudBackupConvexUrl(options: {
    channel: ReleaseChannel
    /** This dashboard's own Convex. */
    convexUrl: string
    /** `NEXT_PUBLIC_CLOUD_BACKUP_CONVEX_URL`, for dev and preview pairs. */
    override: string | undefined
}): string {
    const { channel, convexUrl, override } = options
    const url =
        override ?? (channel === 'canary' ? PRODUCTION_CONVEX_URL : convexUrl)
    return url.replace(/\/$/, '')
}
