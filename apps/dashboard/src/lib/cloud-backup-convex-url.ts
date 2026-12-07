import type { ReleaseChannel } from '@nemu/protocol'

export const PRODUCTION_CONVEX_URL = 'https://veracious-goat-294.convex.cloud'

export function cloudBackupConvexUrl(options: {
    channel: ReleaseChannel
    convexUrl: string
    override: string | undefined
}): string {
    const { channel, convexUrl, override } = options
    const url =
        override ?? (channel === 'canary' ? PRODUCTION_CONVEX_URL : convexUrl)
    return url.replace(/\/$/, '')
}
