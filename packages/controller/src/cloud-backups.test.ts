// Cloud backup on an Access Client (NEM-462): an Owner turns the nightly
// Cloud backup on or off, sets its time, takes one now, and restores one
// onto the Home's Controller or, with Restore a Home, onto new hardware.
// Convex keeps the sealed archives and makes the one-time download grants;
// Core downloads the archive itself, and the key never goes through Convex.

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ApiError } from '@nemu/protocol'
import { createMemoryBackupKeyStore } from './backup-key.ts'
import {
    cloudBackupKeyFor,
    restoreCloudBackup,
    restoreHomeFromCloudBackup,
} from './cloud-backups.ts'
import { ControllerConnection } from './connection.ts'
import { FakePairingController } from './fake-pairing-controller.ts'
import { needsRetirementConfirmation } from './home-backups.ts'
import {
    FakeCloud,
    FakeController,
    fakeAccessClientKeyStore,
    fakeBackupFile,
    fakeControllerConnectors,
} from './testing.ts'
import { FakeLinkController } from './transports/fake-local-link.ts'
import { dataChannelPipe } from './transports/link-pipes.ts'
import { LocalLink } from './transports/local-link.ts'

const HOME = 'home-a'
const RECOVERY_KEY = '765C-3ERV-BDBS-J98F-43XC-4NJB-JYVR-8GV1' // gitleaks:allow (a fixed test Recovery Key)
const connections: ControllerConnection[] = []
const links: LocalLink[] = []

afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
    for (const link of links.splice(0)) link.close()
})

function home(cloud: FakeCloud, role: 'owner' | 'member' = 'owner') {
    return new FakeController({
        controllerId: HOME,
        acceptedAccessClients: ['client-a'],
        role,
        cloud,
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

const fast = { pollIntervalMs: 2, timeoutMs: 2_000 }

/** An archive whose clear header names `controllerId`'s Home. */
const archiveOf = (controllerId: string) => fakeBackupFile({ controllerId })

describe('Cloud backup settings', () => {
    it('an Owner turns it on, sets its time and takes one now, over the Relay too', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        const connection = await connected('relay', home(cloud))

        const on = await connection.setCloudBackup(true)
        assert.equal(on.enabled, true)
        assert.equal(on.cloud?.optedIn, true)

        const timed = await connection.setCloudBackupTime('04:15')
        assert.equal(timed.backupTime, '04:15')

        const taken = await connection.backUpNow()
        assert.equal(taken.lastBackup?.state, 'succeeded')
        assert.equal(cloud.backupsOf(HOME).length, 1)

        const status = await connection.getCloudBackupStatus()
        assert.equal(status.cloud?.backups, 1)
        assert.equal(status.backupTime, '04:15')
    })

    it('a Home whose Owners have no Supporter or Whale Plan cannot turn it on', async () => {
        const cloud = new FakeCloud({ plan: 'community' })
        const connection = await connected('lan', home(cloud))

        await assert.rejects(
            connection.setCloudBackup(true),
            (error: unknown) =>
                error instanceof ApiError &&
                error.code === 'cloud_backup_not_entitled'
        )
    })

    it('Members are refused', async () => {
        const cloud = new FakeCloud({ plan: 'whale' })
        const connection = await connected('lan', home(cloud, 'member'))

        await assert.rejects(
            connection.getCloudBackupStatus(),
            (error: unknown) =>
                error instanceof ApiError && error.code === 'owner_required'
        )
    })
})

describe('Restoring a Cloud backup onto the Home’s Controller', () => {
    it('grants this Controller the download, and reads the outcome once Core is back', async () => {
        const cloud = new FakeCloud({ plan: 'whale' })
        const controller = home(cloud)
        const file = new Uint8Array(9).fill(4)
        const backupId = cloud.store(HOME, file)
        const connection = await connected('lan', controller)

        const outcome = await restoreCloudBackup(connection, {
            convex: cloud.convex,
            api: cloud.api,
            backupId,
            key: { recoveryKey: RECOVERY_KEY },
            onStarted: () => setTimeout(() => controller.finishRestart(), 20),
            ...fast,
        })

        assert.equal(outcome.state, 'restored')
        assert.deepEqual(controller.restores, [
            { key: { recoveryKey: RECOVERY_KEY }, file },
        ])
        assert.deepEqual(cloud.grants, [
            { backupId, forControllerId: HOME, redeemedBy: HOME },
        ])
    })

    it('throws when Core could not download the backup', async () => {
        const cloud = new FakeCloud({ plan: 'whale' })
        const controller = home(cloud)
        const backupId = cloud.store(HOME, new Uint8Array(3))
        cloud.failDownloads = 'download_failed'
        const connection = await connected('lan', controller)

        await assert.rejects(
            restoreCloudBackup(connection, {
                convex: cloud.convex,
                api: cloud.api,
                backupId,
                ...fast,
            }),
            (error: unknown) =>
                error instanceof ApiError && error.code === 'download_failed'
        )
        assert.equal(controller.restores.length, 0)
    })

    it('a Cloud backup of another Controller needs it confirmed retired', async () => {
        const cloud = new FakeCloud({ plan: 'whale' })
        const controller = home(cloud)
        const file = archiveOf('old-home')
        const connection = await connected('lan', controller)
        const restore = (previousControllerRetired: boolean) =>
            restoreCloudBackup(connection, {
                convex: cloud.convex,
                api: cloud.api,
                backupId: cloud.store('old-home', file),
                previousControllerRetired,
                onStarted: () =>
                    setTimeout(() => controller.finishRestart(), 20),
                ...fast,
            })

        await assert.rejects(restore(false), needsRetirementConfirmation)
        assert.equal(controller.restores.length, 0)

        const outcome = await restore(true)
        assert.equal(outcome.state, 'restored')
        assert.deepEqual(controller.restores[0]?.file, file)
    })

    it('is refused over the Relay', async () => {
        const cloud = new FakeCloud({ plan: 'whale' })
        const backupId = cloud.store(HOME, new Uint8Array(3))
        const connection = await connected('relay', home(cloud))

        await assert.rejects(
            restoreCloudBackup(connection, {
                convex: cloud.convex,
                api: cloud.api,
                backupId,
                ...fast,
            }),
            ApiError
        )
        assert.equal(cloud.grants.length, 0)
    })
})

describe('Restore a Home from a Cloud backup', () => {
    function unclaimed(cloud: FakeCloud) {
        const pairing = new FakePairingController({ cloud })
        const core = new FakeLinkController({ pairing })
        // As on a real Local link, a link opens only to the Controller asked
        // for: the restored Home answers as the backup's.
        const openLink = async (controllerId: string) => {
            if (controllerId !== pairing.answersAs) {
                throw new ApiError('not_on_home_network', 'Not on this network')
            }
            const link = new LocalLink(dataChannelPipe(core.connect()), {
                handshakeTimeoutMs: 50,
            })
            links.push(link)
            return link
        }
        return { pairing, openLink }
    }

    it('grants the new Controller the download and seals the key to it', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        const file = new Uint8Array(13).map((_, i) => i)
        const backupId = cloud.store(HOME, file)
        const { pairing, openLink } = unclaimed(cloud)
        const backupKey = crypto.getRandomValues(new Uint8Array(32))

        const result = await restoreHomeFromCloudBackup({
            controllerId: pairing.controllerId,
            openLink,
            convex: cloud.convex,
            api: cloud.api,
            backupId,
            homeControllerId: HOME,
            key: { backupKey },
            previousControllerRetired: true,
            ...fast,
        })

        assert.deepEqual(result, { state: 'restored' })
        assert.deepEqual(pairing.homeRestores, [{ key: { backupKey }, file }])
        assert.deepEqual(cloud.grants, [
            {
                backupId,
                forControllerId: pairing.controllerId,
                redeemedBy: pairing.controllerId,
            },
        ])
    })

    it('throws when the new Controller could not download the backup', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        const backupId = cloud.store(HOME, new Uint8Array(4))
        cloud.failDownloads = 'download_failed'
        const { pairing, openLink } = unclaimed(cloud)

        await assert.rejects(
            restoreHomeFromCloudBackup({
                controllerId: pairing.controllerId,
                openLink,
                convex: cloud.convex,
                api: cloud.api,
                backupId,
                homeControllerId: HOME,
                key: { recoveryKey: RECOVERY_KEY },
                previousControllerRetired: true,
                ...fast,
            }),
            (error: unknown) =>
                error instanceof ApiError && error.code === 'download_failed'
        )
        assert.equal(pairing.claimed, false)
    })

    it('asks for no grant from a Controller that is not the one discovered', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        const backupId = cloud.store(HOME, new Uint8Array(4))
        const { pairing, openLink } = unclaimed(cloud)

        await assert.rejects(
            restoreHomeFromCloudBackup({
                controllerId: 'ctl_someone_else',
                // A link that reaches another Controller than the one asked for.
                openLink: () => openLink(pairing.answersAs),
                convex: cloud.convex,
                api: cloud.api,
                backupId,
                homeControllerId: HOME,
                key: { recoveryKey: RECOVERY_KEY },
                previousControllerRetired: true,
                ...fast,
            }),
            ApiError
        )
        assert.equal(cloud.grants.length, 0)
    })
})

describe('The Backup key for a Cloud backup', () => {
    it('is the one this client keeps for the backup’s Home and generation', async () => {
        const store = createMemoryBackupKeyStore()
        const privateKey = crypto.getRandomValues(new Uint8Array(32))
        await store.save(HOME, { generation: 2, privateKey })

        const key = await cloudBackupKeyFor(
            { controllerId: HOME, keyGeneration: 2 },
            store
        )
        assert.deepEqual(key, { backupKey: privateKey })
        assert.equal(
            await cloudBackupKeyFor(
                { controllerId: HOME, keyGeneration: 1 },
                store
            ),
            null
        )
        assert.equal(
            await cloudBackupKeyFor(
                { controllerId: 'other', keyGeneration: 2 },
                store
            ),
            null
        )
    })
})
