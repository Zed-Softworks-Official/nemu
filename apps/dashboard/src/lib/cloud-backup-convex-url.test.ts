import { describe, expect, it } from 'vitest'
import {
    cloudBackupConvexUrl,
    PRODUCTION_CONVEX_URL,
} from './cloud-backup-convex-url'

const CANARY_CONVEX = 'https://oceanic-mouse-325.convex.cloud'

describe('cloudBackupConvexUrl', () => {
    it('reads a Canary Home’s Cloud backups from production Convex, where Core uploads them', () => {
        expect(
            cloudBackupConvexUrl({
                channel: 'canary',
                convexUrl: CANARY_CONVEX,
                override: undefined,
            })
        ).toBe(PRODUCTION_CONVEX_URL)
    })

    it('keeps the Stable dashboard on its own Convex', () => {
        expect(
            cloudBackupConvexUrl({
                channel: 'stable',
                convexUrl: 'https://kind-goat-123.convex.cloud',
                override: undefined,
            })
        ).toBe('https://kind-goat-123.convex.cloud')
    })

    it('takes an override, for a dev or preview pair of deployments', () => {
        expect(
            cloudBackupConvexUrl({
                channel: 'canary',
                convexUrl: CANARY_CONVEX,
                override: 'https://happy-animal-123.convex.cloud/',
            })
        ).toBe('https://happy-animal-123.convex.cloud')
    })
})
