// Restore a Home onto new hardware from an Owner's device (NEM-464): the
// Owner picks one of the Cloud backups of Homes they own, the new
// Controller downloads it with a one-time grant, and the key that opens it
// is the Backup key this device keeps, or the Recovery Key when it keeps
// none of that generation.

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ApiError } from '@nemu/protocol'
import {
    type BackupKeyStore,
    createMemoryBackupKeyStore,
    syncBackupKey,
} from './backup-key.ts'
import {
    listRestorableCloudBackups,
    type RestorableCloudBackup,
    restoreHomeFromOwnedCloudBackup,
} from './cloud-home-restore.ts'
import { ControllerConnection } from './connection.ts'
import { FakePairingController } from './fake-pairing-controller.ts'
import {
    FakeCloud,
    FakeController,
    fakeAccessClientKeyStore,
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

const fast = { pollIntervalMs: 2, timeoutMs: 2_000 }

/** The Owner's phone reached the old Home at home, so it keeps its key. */
async function ownerPhoneOf(controller: FakeController) {
    const store = createMemoryBackupKeyStore()
    const connection = new ControllerConnection({
        controllerId: HOME,
        reprobeIntervalMs: 60_000,
        accessClientKeyStore: fakeAccessClientKeyStore({ [HOME]: 'phone' }),
        connectors: fakeControllerConnectors(controller),
    })
    connections.push(connection)
    await connection.start()
    assert.equal(
        await syncBackupKey({ connection, controllerId: HOME, store }),
        'stored'
    )
    connection.stop()
    return store
}

function oldHome() {
    return new FakeController({
        controllerId: HOME,
        acceptedAccessClients: ['phone'],
        role: 'owner',
    })
}

/** New hardware, unclaimed, its Claim window open. */
function newController(cloud: FakeCloud) {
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

async function onlyBackup(cloud: FakeCloud): Promise<RestorableCloudBackup> {
    const [backup] = await listRestorableCloudBackups(cloud)
    assert.ok(backup)
    return backup
}

function restore(
    cloud: FakeCloud,
    target: ReturnType<typeof newController>,
    backup: RestorableCloudBackup,
    backupKeyStore: BackupKeyStore,
    recoveryKey?: string
) {
    return restoreHomeFromOwnedCloudBackup({
        backup,
        controllerId: target.pairing.controllerId,
        openLink: target.openLink,
        convex: cloud.convex,
        api: cloud.api,
        backupKeyStore,
        ...(recoveryKey === undefined ? {} : { recoveryKey }),
        previousControllerRetired: true,
        ...fast,
    })
}

describe('Restore a Home onto new hardware from an Owner’s device', () => {
    it('an Owner whose phone keeps the Backup key restores without the Recovery Key', async () => {
        const home = oldHome()
        const store = await ownerPhoneOf(home)
        const cloud = new FakeCloud({ plan: 'supporter' })
        const file = new Uint8Array(9).map((_, i) => i)
        cloud.store(HOME, file, home.backupKey.generation)
        const target = newController(cloud)

        const result = await restore(
            cloud,
            target,
            await onlyBackup(cloud),
            store
        )

        assert.deepEqual(result, { state: 'restored', controllerId: HOME })
        assert.deepEqual(target.pairing.homeRestores, [
            { key: { backupKey: home.backupKey.privateKey }, file },
        ])
    })

    it('an Owner with no Owner device left restores with the Recovery Key', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        const file = new Uint8Array(6).map((_, i) => i)
        cloud.store(HOME, file)
        const target = newController(cloud)
        const backup = await onlyBackup(cloud)
        const newPhone = createMemoryBackupKeyStore()

        assert.deepEqual(await restore(cloud, target, backup, newPhone), {
            state: 'recovery_key_needed',
            reason: 'no_key',
        })
        assert.equal(cloud.grants.length, 0)

        const result = await restore(
            cloud,
            target,
            backup,
            newPhone,
            RECOVERY_KEY
        )

        assert.deepEqual(result, { state: 'restored', controllerId: HOME })
        assert.deepEqual(target.pairing.homeRestores, [
            { key: { recoveryKey: RECOVERY_KEY }, file },
        ])
    })

    it('asks for the Recovery Key when the phone keeps an older generation', async () => {
        const home = oldHome()
        const store = await ownerPhoneOf(home)
        const cloud = new FakeCloud({ plan: 'supporter' })
        cloud.store(HOME, new Uint8Array(4), home.backupKey.generation + 1)
        const target = newController(cloud)

        assert.deepEqual(
            await restore(cloud, target, await onlyBackup(cloud), store),
            { state: 'recovery_key_needed', reason: 'no_key' }
        )
    })

    it('sends nothing when what the Owner typed is not a Recovery Key', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        cloud.store(HOME, new Uint8Array(4))
        const target = newController(cloud)

        const result = await restore(
            cloud,
            target,
            await onlyBackup(cloud),
            createMemoryBackupKeyStore(),
            'not a key'
        )

        assert.deepEqual(result, {
            state: 'recovery_key_needed',
            reason: 'invalid',
        })
        assert.equal(cloud.grants.length, 0)
        assert.equal(target.pairing.homeRestores.length, 0)
    })

    it('asks again when the Recovery Key does not open the backup', async () => {
        const cloud = new FakeCloud({ plan: 'supporter' })
        cloud.store(HOME, new Uint8Array(4))
        const target = newController(cloud)
        target.pairing.homeRestoreAnswer = { refuse: 'wrong_recovery_key' }

        const result = await restore(
            cloud,
            target,
            await onlyBackup(cloud),
            createMemoryBackupKeyStore(),
            RECOVERY_KEY
        )

        assert.deepEqual(result, {
            state: 'recovery_key_needed',
            reason: 'wrong',
        })
        assert.equal(target.pairing.claimed, false)
    })

    it('reports a restore that failed and left the Controller unclaimed', async () => {
        const home = oldHome()
        const store = await ownerPhoneOf(home)
        const cloud = new FakeCloud({ plan: 'supporter' })
        cloud.store(HOME, new Uint8Array(4), home.backupKey.generation)
        const target = newController(cloud)
        target.pairing.homeRestoreAnswer = { fail: 'health_gate_failed' }

        const result = await restore(
            cloud,
            target,
            await onlyBackup(cloud),
            store
        )

        assert.equal(result.state, 'failed')
        assert.equal(
            result.state === 'failed' && result.code,
            'health_gate_failed'
        )
    })

    it('reports a restored Home that failed its health gate and brought the unclaimed Controller back', async () => {
        const home = oldHome()
        const store = await ownerPhoneOf(home)
        const cloud = new FakeCloud({ plan: 'supporter' })
        cloud.store(HOME, new Uint8Array(4), home.backupKey.generation)
        const target = newController(cloud)
        target.pairing.homeRestoreAnswer = { gateFails: 'health_gate_failed' }
        target.pairing.healthGateReads = 2

        const result = await restore(
            cloud,
            target,
            await onlyBackup(cloud),
            store
        )

        assert.equal(
            result.state === 'failed' && result.code,
            'health_gate_failed'
        )
        assert.equal(target.pairing.answersAs, target.pairing.controllerId)
    })
})

describe('The Cloud backups an Owner can restore', () => {
    it('lists every owned Home’s backups together, newest first', async () => {
        const cloud = new FakeCloud({ plan: 'whale' })
        const tick = () => new Promise((resolve) => setTimeout(resolve, 2))
        const first = cloud.store('home-a', new Uint8Array(1))
        await tick()
        const second = cloud.store('home-b', new Uint8Array(2))
        await tick()
        const third = cloud.store('home-a', new Uint8Array(3))

        const backups = await listRestorableCloudBackups(cloud)

        assert.deepEqual(
            backups.map((b) => [b.backupId, b.controllerId, b.homeName]),
            [
                [third, 'home-a', 'home-a'],
                [second, 'home-b', 'home-b'],
                [first, 'home-a', 'home-a'],
            ]
        )
    })
})
