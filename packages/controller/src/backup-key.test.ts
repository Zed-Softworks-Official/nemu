// The Home's Backup key on an Access Client (NEM-461, ADR-0050): an Owner's
// Access Client keeps the current one with its other keys, replaces it when
// Core rotates it, and drops it when its Account stops being an Owner.

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import type { AccessClientSecretStorage } from './access-client-keys.ts'
import {
    type BackupKeyStore,
    createMemoryBackupKeyStore,
    createSecretBackupKeyStore,
    syncBackupKey,
} from './backup-key.ts'
import { ControllerConnection } from './connection.ts'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'

const HOME = 'home-a'
const connections: ControllerConnection[] = []

afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
})

function home(role: 'owner' | 'member') {
    const controller = new FakeController({
        controllerId: HOME,
        acceptedAccessClients: ['client-a'],
        role,
    })
    return controller
}

async function connected(via: 'lan' | 'relay', controller: FakeController) {
    controller.lanReachable = via === 'lan'
    const connection = new ControllerConnection({
        controllerId: HOME,
        reprobeIntervalMs: 60_000,
        accessClientKeyStore: fakeAccessClientKeyStore({ [HOME]: 'client-a' }),
        connectors: fakeControllerConnectors(controller),
    })
    connections.push(connection)
    await connection.start()
    assert.equal(connection.getStatus().mode, via)
    return connection
}

async function sync(connection: ControllerConnection, store: BackupKeyStore) {
    return await syncBackupKey({ connection, controllerId: HOME, store })
}

/** What `read` gives once it gives something, within a few event-loop turns. */
async function eventually<T>(read: () => Promise<T | null>): Promise<T | null> {
    for (let turn = 0; turn < 50; turn++) {
        const value = await read()
        if (value !== null) return value
        await new Promise((resolve) => setTimeout(resolve, 1))
    }
    return null
}

describe('The Backup key on an Access Client', () => {
    it('an Owner on the Home network keeps the current Backup key', async () => {
        const controller = home('owner')
        const store = createMemoryBackupKeyStore()

        assert.equal(
            await sync(await connected('lan', controller), store),
            'stored'
        )

        assert.deepEqual(await store.load(HOME), controller.backupKey)
        assert.equal(controller.backupKey.generation, 1)
    })

    it('replaces the key it holds when Core rotates it', async () => {
        const controller = home('owner')
        const store = createMemoryBackupKeyStore()
        const connection = await connected('lan', controller)
        await sync(connection, store)
        const first = await store.load(HOME)

        assert.equal(await sync(connection, store), 'unchanged')
        controller.rotateBackupKey()
        assert.equal(await sync(connection, store), 'stored')

        const held = await store.load(HOME)
        assert.equal(held?.generation, 2)
        assert.notDeepEqual(held?.privateKey, first?.privateKey)
    })

    it('a Member never holds one, and a demoted Owner drops the one it held', async () => {
        const member = home('member')
        const memberStore = createMemoryBackupKeyStore()
        assert.equal(
            await sync(await connected('lan', member), memberStore),
            'cleared'
        )
        assert.equal(await memberStore.load(HOME), null)

        const owner = home('owner')
        const store = createMemoryBackupKeyStore()
        const connection = await connected('lan', owner)
        await sync(connection, store)
        owner.role = 'member'
        assert.equal(await sync(connection, store), 'cleared')
        assert.equal(await store.load(HOME), null)
    })

    it('over the Relay keeps what it holds, since the key never travels there', async () => {
        const controller = home('owner')
        const store = createMemoryBackupKeyStore()
        await sync(await connected('lan', controller), store)
        const held = await store.load(HOME)
        controller.rotateBackupKey()

        const away = await connected('relay', controller)
        assert.equal(await sync(away, store), 'unavailable')
        assert.deepEqual(await store.load(HOME), held)
        assert.deepEqual(controller.backupKeyRequests, ['lan'])
    })

    it('refuses a key whose halves do not match', async () => {
        const controller = home('owner')
        controller.backupKeyReply = (reply) => ({
            ...reply,
            publicKey: reply.publicKey.replace(/^./, (c) =>
                c === 'A' ? 'B' : 'A'
            ),
        })
        const store = createMemoryBackupKeyStore()
        await assert.rejects(sync(await connected('lan', controller), store))
        assert.equal(await store.load(HOME), null)
    })

    it('an Owner connection with a key store keeps the key each time it reaches the Home', async () => {
        const controller = home('owner')
        const store = createMemoryBackupKeyStore()
        const connection = new ControllerConnection({
            controllerId: HOME,
            reprobeIntervalMs: 60_000,
            accessClientKeyStore: fakeAccessClientKeyStore({
                [HOME]: 'client-a',
            }),
            backupKeyStore: store,
            connectors: fakeControllerConnectors(controller),
        })
        connections.push(connection)
        await connection.start()

        assert.deepEqual(
            await eventually(() => store.load(HOME)),
            controller.backupKey
        )
    })

    it('keeps the key in the platform secret store, one record per Home', async () => {
        const kept = new Map<string, string>()
        const storage: AccessClientSecretStorage = {
            get: (key) => kept.get(key) ?? null,
            set: (key, value) => {
                kept.set(key, value)
            },
            delete: (key) => {
                kept.delete(key)
            },
        }
        const store = createSecretBackupKeyStore(storage)
        const key = { generation: 3, privateKey: new Uint8Array(32).fill(5) }

        await store.save(HOME, key)
        assert.deepEqual(
            await createSecretBackupKeyStore(storage).load(HOME),
            key
        )
        assert.equal(await store.load('home-b'), null)

        kept.set(HOME, '{"version":1,"generation":0,"privateKey":"AA"}')
        assert.equal(await store.load(HOME), null)
        await store.save(HOME, key)
        await store.clear(HOME)
        assert.equal(kept.size, 0)
    })
})
