import type { ReleaseChannel } from '@nemu/protocol'

import { env } from '~/env'

const PUBLIC_DASHBOARD_URL: Record<ReleaseChannel, string> = {
    stable: 'https://app.nemu.sh',
    canary: 'https://canary.nemu.sh',
}

export const DASHBOARD_CHANNEL: ReleaseChannel =
    env.NEXT_PUBLIC_RELEASE_CHANNEL ?? 'stable'

export const OTHER_DASHBOARD_URL: string = (
    env.NEXT_PUBLIC_OTHER_DASHBOARD_URL ??
    PUBLIC_DASHBOARD_URL[DASHBOARD_CHANNEL === 'stable' ? 'canary' : 'stable']
).replace(/\/$/, '')
