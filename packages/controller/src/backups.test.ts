import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ApiError, PLAN_CATALOG } from '@nemu/protocol'
import {
    backupActionsOver,
    backupKeyChangedSinceSeen,
    cloudBackupNotices,
    cloudBackupPlanState,
    cloudBackupStorage,
    createMemoryBackupKeySeenStore,
    deleteCloudBackup,
    downloadCloudBackup,
    isLastCloudBackup,
    lastBackupSummary,
    loadBackups,
    restoreDroppedThisClient,
    retentionLabel,
} from './backups.ts'
import { restoreCloudBackup } from './cloud-backups.ts'
import { ControllerConnection } from './connection.ts'
import { restoreBackupFile } from './home-backups.ts'
import {
    FakeCloud,
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'

const HOME = 'home-a'
const connections: ControllerConnection[] = []

afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
})

function home(
    cloud: FakeCloud | undefined,
    role: 'owner' | 'member' = 'owner'
) {
    return new FakeController({
        controllerId: HOME,
        acceptedAccessClients: ['client-a'],
        role,
        ...(cloud ? { cloud } : {}),
    })
}

async function connected(via: 'lan' | 'relay', controller: FakeController) {
    controller.lanReachable = via === 'lan'
    const connection = new ControllerConnection({
        controllerId: HOME,
        reprobeIntervalMs: 5,
        accessClientKeyStore: fakeAccessClientKeyStore({ [HOME]: 'client-a' }),
        connectors: fakeControllerConnectors(controller),
    })
    connections.push(connection)
    await connection.start()
    assert.equal(connection.getStatus().mode, via)
    return connection
}

function localRecord(id: string, createdAt: string, keyGeneration = 1) {
    return {
        id,
        createdAt,
        savedBy: { userId: 'user_b', email: 'b@example.com' },
        bytes: 2048,
        platformVersion: '0.4.0',
        keyGeneration,
    }
}

describe('loadBackups', () => {
    it('lists Cloud backups and local records together, newest first', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        const controller = home(cloud)
        const older = cloud.store(HOME, new Uint8Array(10))
        const newer = cloud.store(HOME, new Uint8Array(20))
        cloud.backupsOf(HOME)
        const now = Date.now()
        controller.localBackups = [
            localRecord('local-new', new Date(now + 60_000).toISOString()),
            localRecord('local-old', new Date(now - 60_000).toISOString()),
        ]
        const connection = await connected('lan', controller)

        const overview = await loadBackups({
            connection,
            controllerId: HOME,
            cloud: { convex: cloud.convex, api: cloud.api },
        })

        const ids = overview.entries.map((entry) => entry.id)
        assert.equal(ids[0], 'local-new')
        assert.equal(ids.at(-1), 'local-old')
        assert.deepEqual(new Set(ids.slice(1, 3)), new Set([older, newer]))
        const local = overview.entries[0]
        assert.equal(local?.kind, 'local')
        assert.equal(
            local?.kind === 'local' ? local.savedBy : null,
            'b@example.com'
        )
        assert.equal(local?.bytes, 2048)
        assert.equal(local?.platformVersion, '0.4.0')
        assert.equal(overview.cloud?.plan, 'supporter')
        assert.equal(overview.status?.enabled, false)
    })

    it('marks a backup under an older Backup key as needing that key', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        const controller = home(cloud)
        cloud.store(HOME, new Uint8Array(10), 1)
        controller.localBackups = [
            localRecord('local-old-key', new Date().toISOString(), 1),
        ]
        controller.rotateBackupKey()
        cloud.store(HOME, new Uint8Array(10), 2)
        const connection = await connected('lan', controller)

        const { entries, keyGeneration } = await loadBackups({
            connection,
            controllerId: HOME,
            cloud: { convex: cloud.convex, api: cloud.api },
        })

        assert.equal(keyGeneration, 2)
        assert.equal(entries.length, 3)
        for (const entry of entries) {
            assert.equal(entry.needsOldKey, entry.keyGeneration === 1)
        }
    })

    it('still lists the local records when Convex is not reachable', async () => {
        const controller = home(undefined)
        controller.localBackups = [
            localRecord('local-a', new Date().toISOString()),
        ]
        const connection = await connected('relay', controller)
        const failing = new FakeCloud({ plan: 'supporter' })
        const convex = {
            query: async () => {
                throw new Error('offline')
            },
            mutation: failing.convex.mutation,
        } as unknown as FakeCloud['convex']

        const overview = await loadBackups({
            connection,
            controllerId: HOME,
            cloud: { convex, api: failing.api },
        })

        assert.deepEqual(
            overview.entries.map((entry) => entry.id),
            ['local-a']
        )
        assert.equal(overview.cloud, null)
        assert.equal(overview.cloudError, 'offline')
    })

    it('refuses a Member, who sees nothing about backups', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        const connection = await connected('lan', home(cloud, 'member'))

        await assert.rejects(
            loadBackups({
                connection,
                controllerId: HOME,
                cloud: { convex: cloud.convex, api: cloud.api },
            }),
            (error: unknown) =>
                error instanceof ApiError && error.code === 'owner_required'
        )
    })
})

describe('backupKeyChangedSinceSeen', () => {
    it('says the Backup key changed once its generation is newer than this client last saw', async () => {
        const controller = home(undefined)
        const connection = await connected('relay', controller)
        const store = createMemoryBackupKeySeenStore()
        const changed = () =>
            backupKeyChangedSinceSeen({ connection, controllerId: HOME, store })

        assert.equal(await changed(), false)
        assert.equal(await changed(), false)
        controller.rotateBackupKey()
        assert.equal(await changed(), true)
        assert.equal(await changed(), false)
    })

    it('says nothing to a Member, who never sees the Backup key', async () => {
        const controller = home(undefined, 'member')
        const connection = await connected('lan', controller)
        const store = createMemoryBackupKeySeenStore()
        store.save(HOME, 1)
        controller.rotateBackupKey()

        assert.equal(
            await backupKeyChangedSinceSeen({
                connection,
                controllerId: HOME,
                store,
            }),
            false
        )
    })
})

describe('backupActionsOver', () => {
    it('allows every action on a Local link', () => {
        const actions = backupActionsOver('lan')
        assert.equal(actions.localLinkOnly, null)
        assert.equal(actions.saveLocalBackup, true)
        assert.equal(actions.restore, true)
        assert.equal(actions.replaceRecoveryKey, true)
    })

    it('explains the Local-link-only actions over the Relay', () => {
        const actions = backupActionsOver('relay')
        assert.equal(actions.saveLocalBackup, false)
        assert.equal(actions.restore, false)
        assert.equal(actions.replaceRecoveryKey, false)
        assert.match(actions.localLinkOnly ?? '', /Home network/)
    })
})

describe('Cloud backup settings', () => {
    it('counts the Cloud backups kept against retention', () => {
        assert.equal(retentionLabel(2, 2), '2 of 2 kept')
        assert.equal(retentionLabel(1, 7), '1 of 7 kept')
    })

    it('labels the storage a Home used in the units Plans are sold in', () => {
        assert.deepEqual(
            cloudBackupStorage({
                usedBytes: 1_250_000_000,
                allowedBytes: 3_000_000_000,
            }),
            { label: '1.3 GB of 3 GB used', share: 1.25 / 3 }
        )
        assert.equal(
            cloudBackupStorage({ usedBytes: 0, allowedBytes: 1_000_000_000 })
                ?.label,
            '0 B of 1 GB used'
        )
    })

    it('shows no storage without an allowance or from an older Controller', () => {
        assert.equal(
            cloudBackupStorage({ usedBytes: 5, allowedBytes: 0 }),
            null
        )
        assert.equal(cloudBackupStorage({}), null)
        assert.equal(cloudBackupStorage(null), null)
    })

    const healthy = { banner: false, lastBackup: null, nightsWithoutSuccess: 0 }
    const used = (usedBytes: number) =>
        cloudBackupStorage({ usedBytes, allowedBytes: 100 })
    const titles = (...args: Parameters<typeof cloudBackupNotices>) =>
        cloudBackupNotices(...args).map((notice) => notice.title)

    it('warns from 80% of the storage', () => {
        assert.deepEqual(titles(healthy, used(79)), [])
        assert.deepEqual(titles(healthy, used(80)), [
            'Cloud backup storage is almost full',
        ])
        assert.deepEqual(titles(healthy, used(100)), [
            'Cloud backup storage is full',
        ])
    })

    it('tells an Owner whose backup didn’t fit to save a local one, once', () => {
        const refused = {
            banner: false,
            nightsWithoutSuccess: 1,
            lastBackup: {
                state: 'failed' as const,
                code: 'storage_limit',
                at: '2026-12-05T03:30:00Z',
            },
        }
        const [notice, ...rest] = cloudBackupNotices(refused, used(99))
        assert.deepEqual(rest, [])
        assert.equal(notice?.tone, 'destructive')
        assert.match(notice?.description ?? '', /local backup/)
        assert.doesNotMatch(notice?.description ?? '', /History/)
        assert.deepEqual(
            titles(
                { ...refused, banner: true, nightsWithoutSuccess: 3 },
                used(99)
            ),
            ['No Cloud backup has succeeded for 3 nights in a row']
        )
    })

    it('shows lost nights and nearly full storage as two causes', () => {
        assert.equal(
            titles(
                { ...healthy, banner: true, nightsWithoutSuccess: 3 },
                used(90)
            ).length,
            2
        )
    })

    it('says which Plans include Cloud backup on Community', () => {
        const state = cloudBackupPlanState({
            plan: 'community',
            lapsedAt: null,
            deleteAt: null,
        })
        assert.equal(state.kind, 'needsPlan')
        assert.equal(
            state.message,
            `Cloud backup needs a ${PLAN_CATALOG.supporter.name} Plan.`
        )
    })

    it('counts down to deletion when the Plan lapsed', () => {
        const now = Date.UTC(2026, 11, 5)
        const state = cloudBackupPlanState(
            {
                plan: 'community',
                lapsedAt: now - 2 * 86_400_000,
                deleteAt: now + 28 * 86_400_000 - 1,
            },
            now
        )
        assert.equal(state.kind, 'lapsed')
        assert.equal(state.kind === 'lapsed' && state.daysLeft, 28)
        assert.match(
            state.message,
            /^No Plan covers this Home any more\. .* 28 days/
        )
    })

    it('names the Plan that entitles the Home', () => {
        const state = cloudBackupPlanState({
            plan: 'whale',
            lapsedAt: null,
            deleteAt: null,
        })
        assert.equal(state.kind, 'entitled')
        assert.equal(
            state.message,
            `Included with the ${PLAN_CATALOG.whale.name} Plan.`
        )
    })

    it('summarises the Last backup', () => {
        assert.equal(lastBackupSummary(null), 'No Cloud backup yet')
        assert.match(
            lastBackupSummary({
                state: 'skipped',
                reason: 'An Update was running',
                at: '2026-12-05T03:30:00Z',
            }),
            /^Skipped: An Update was running/
        )
        assert.match(
            lastBackupSummary({
                state: 'failed',
                at: '2026-12-05T03:30:00Z',
            }),
            /^Failed/
        )
    })
})

describe('Cloud backup actions', () => {
    it('downloads a Cloud backup with a grant any browser can use, over the Relay too', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        const backupId = cloud.store(HOME, new Uint8Array(10))

        const { url } = await downloadCloudBackup({
            convex: cloud.convex,
            api: cloud.api,
            backupId,
        })

        assert.match(url, /grant=/)
        assert.deepEqual(cloud.grants, [{ backupId }])
    })

    it('deletes a Cloud backup and knows when it was the last one', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        const first = cloud.store(HOME, new Uint8Array(10))
        const second = cloud.store(HOME, new Uint8Array(10))
        const entries = () =>
            cloud.backupsOf(HOME).map((backup) => ({
                kind: 'cloud' as const,
                id: backup.backupId,
            }))

        assert.equal(isLastCloudBackup(entries(), first), false)
        await deleteCloudBackup({
            convex: cloud.convex,
            api: cloud.api,
            backupId: second,
        })
        assert.deepEqual(
            cloud.backupsOf(HOME).map((backup) => backup.backupId),
            [first]
        )
        assert.equal(isLastCloudBackup(entries(), first), true)
    })
})

describe('restoreDroppedThisClient', () => {
    it('recognises an Access Client the restored Home never knew', async () => {
        const controller = home(undefined)
        const connection = await connected('lan', controller)
        const file = new TextEncoder().encode('NEMUHOME fake Home')

        const error = await restoreBackupFile(connection, {
            file,
            pollIntervalMs: 2,
            timeoutMs: 2_000,
            onStarted: () => {
                controller.forgetAccessClient('client-a')
                controller.finishRestart()
            },
        }).catch((caught: unknown) => caught)

        assert.equal(restoreDroppedThisClient(error), true)
        assert.equal(restoreDroppedThisClient(new Error('other')), false)
    })

    it('ends a Cloud backup restore the same way', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        const controller = home(cloud)
        const backupId = cloud.store(
            HOME,
            new TextEncoder().encode('NEMUHOME fake Home')
        )
        const connection = await connected('lan', controller)

        const error = await restoreCloudBackup(connection, {
            convex: cloud.convex,
            api: cloud.api,
            backupId,
            pollIntervalMs: 2,
            timeoutMs: 2_000,
            onStarted: () => {
                controller.forgetAccessClient('client-a')
                controller.finishRestart()
            },
        }).catch((caught: unknown) => caught)

        assert.equal(restoreDroppedThisClient(error), true)
    })
})
