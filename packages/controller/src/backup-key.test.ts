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

    it('over the Relay brings the key up to date too, sealed end to end', async () => {
        const controller = home('owner')
        const store = createMemoryBackupKeyStore()
        await sync(await connected('lan', controller), store)
        controller.rotateBackupKey()

        const away = await connected('relay', controller)
        assert.equal(await sync(away, store), 'stored')
        assert.deepEqual(await store.load(HOME), controller.backupKey)
        assert.deepEqual(controller.backupKeyRequests, ['lan', 'relay'])
    })

    it('a Member promoted while away gets the key once it sees its new role', async () => {
        const controller = home('member')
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
        controller.lanReachable = false
        await connection.start()
        assert.equal(connection.getStatus().mode, 'relay')
        assert.equal((await connection.getSession()).role, 'member')
        assert.equal(await store.load(HOME), null)

        controller.role = 'owner'
        assert.equal((await connection.getSession()).role, 'owner')

        assert.deepEqual(
            await eventually(() => store.load(HOME)),
            controller.backupKey
        )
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
        controller.lanReachable = false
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

// Core makes the next generation in the same transaction that ends an
// Owner's access (platform/home/src/backup_key.rs, `rotate_on`).
describe('The fake rotates the Backup key when an Owner goes, as Core does', () => {
    const OWNER = {
        id: 'member-ada',
        userId: 'user_ada',
        email: 'ada@example.com',
        displayName: 'Ada',
        role: 'owner' as const,
        status: 'active' as const,
        createdAt: '2026-01-01T00:00:00.000Z',
    }
    const OTHER_OWNER = {
        ...OWNER,
        id: 'member-cleo',
        userId: 'user_cleo',
        email: 'cleo@example.com',
    }
    const MEMBER = {
        ...OWNER,
        id: 'member-ben',
        userId: 'user_ben',
        email: 'ben@example.com',
        role: 'member' as const,
    }
    const PENDING_OWNER = {
        ...OTHER_OWNER,
        id: 'member-dee',
        userId: null,
        email: 'dee@example.com',
        status: 'pending' as const,
    }

    function household() {
        const controller = home('owner')
        controller.members = [OWNER, OTHER_OWNER, MEMBER, PENDING_OWNER]
        controller.accessClients = [
            {
                id: 'cleo-phone',
                label: 'Cleo’s phone',
                createdAt: '2026-01-01T00:00:00.000Z',
                lastSeenAt: null,
                userId: 'user_cleo',
            },
            {
                id: 'ben-phone',
                label: 'Ben’s phone',
                createdAt: '2026-01-01T00:00:00.000Z',
                lastSeenAt: null,
                userId: 'user_ben',
            },
        ]
        return controller
    }

    it('when an Owner is removed, but not a Member or a pending Owner', async () => {
        const controller = household()
        const connection = await connected('lan', controller)

        await connection.removeMember(MEMBER.id)
        await connection.removeMember(PENDING_OWNER.id)
        assert.equal(controller.backupKey.generation, 1)

        await connection.removeMember(OTHER_OWNER.id)
        assert.equal(controller.backupKey.generation, 2)
        assert.deepEqual(
            controller.members.map((member) => member.id),
            [OWNER.id]
        )
    })

    it('when an Owner’s device is revoked, but not a Member’s', async () => {
        const controller = household()
        const connection = await connected('lan', controller)

        await connection.revokeAccessClient('ben-phone')
        assert.equal(controller.backupKey.generation, 1)

        await connection.revokeAccessClient('cleo-phone')
        assert.equal(controller.backupKey.generation, 2)
        // Core deletes a revoked device, as the fake does.
        assert.deepEqual(controller.accessClients, [])
    })

    it('a Member removes only themselves', async () => {
        const controller = household()
        controller.role = 'member'
        controller.accessClients.push({
            id: 'client-a',
            label: 'Ben’s laptop',
            createdAt: '2026-01-01T00:00:00.000Z',
            lastSeenAt: null,
            userId: MEMBER.userId,
        })
        const connection = await connected('lan', controller)

        await assert.rejects(connection.removeMember(OTHER_OWNER.id), {
            code: 'owner_required',
        })
        await connection.removeMember(MEMBER.id)
        assert.deepEqual(
            controller.members.map((member) => member.id),
            [OWNER.id, OTHER_OWNER.id, PENDING_OWNER.id]
        )
    })

    it('when an Owner leaves or revokes their own device, but not a Member', async () => {
        for (const leave of [
            (connection: ControllerConnection) => connection.leaveHome(),
            (connection: ControllerConnection) =>
                connection.revokeCurrentAccessClient(),
        ]) {
            const member = household()
            member.role = 'member'
            await leave(await connected('lan', member))
            assert.equal(member.backupKey.generation, 1)

            const owner = household()
            await leave(await connected('lan', owner))
            assert.equal(owner.backupKey.generation, 2)
        }
    })
})
