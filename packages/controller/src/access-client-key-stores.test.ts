// Credential stores for Access Client keys (NEM-130): the byte store mobile
// puts in the operating system's key store, the dashboard's Web Crypto store,
// and staging for one pairing run.

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ApiError } from '@nemu/protocol'
import {
    ed25519PublicKey,
    ed25519Verify,
    utf8Encode,
    verifyGrant,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import {
    type AccessClientEnrollment,
    type AccessClientKeyStore,
    type AccessClientSecretStorage,
    createMemoryAccessClientKeyStore,
    createSecretAccessClientKeyStore,
    serializeEnrollment,
    stageAccessClientKeys,
} from './access-client-keys.ts'
import { FakePairingController } from './fake-pairing-controller.ts'
import { pairOverLocalLink } from './local-link-pairing.ts'
import { FakeLinkController } from './transports/fake-local-link.ts'
import { dataChannelPipe } from './transports/link-pipes.ts'
import { LocalLink } from './transports/local-link.ts'
import {
    type AccessClientKeyDatabase,
    createWebAccessClientKeyStore,
    UNSUPPORTED_BROWSER_ERROR_CODE,
} from './web-access-client-keys.ts'

const LAKE = `nemu_${'a'.repeat(32)}`
const CITY = `nemu_${'c'.repeat(32)}`
const BARN = `nemu_${'b'.repeat(32)}`
const OLD_FORMAT_ID = 'nemu_0123456789abcdef'

function enrollment(
    controllerId: string,
    extra: Partial<AccessClientEnrollment> = {}
): AccessClientEnrollment {
    return {
        controllerId,
        accessClientId: `ac-${controllerId}`,
        membershipId: `mem-${controllerId}`,
        grant: 'header.payload.signature',
        controllerSigningKey: ed25519PublicKey(new Uint8Array(32).fill(7)),
        controllerEncryptionKey: x25519PublicKey(new Uint8Array(32).fill(9)),
        ...extra,
    }
}

async function signs(store: AccessClientKeyStore, controllerId: string) {
    const record = await store.load(controllerId)
    assert.ok(record, 'record loads')
    const message = utf8Encode('nemu-local-session-v1')
    const signature = await record.keys.signer.sign(message)
    assert.equal(
        ed25519Verify(record.keys.signingKey, message, signature),
        true,
        'signs with the key it advertises'
    )
    return record
}

function memorySecrets(): AccessClientSecretStorage & {
    values: Map<string, string>
} {
    const values = new Map<string, string>()
    return {
        values,
        get: (id) => values.get(id) ?? null,
        set: (id, value) => {
            values.set(id, value)
        },
        delete: (id) => {
            values.delete(id)
        },
    }
}

/** IndexedDB keeps structured clones, which keep CryptoKeys opaque. */
function memoryDatabase(): AccessClientKeyDatabase & {
    values: Map<string, unknown>
} {
    const values = new Map<string, unknown>()
    return {
        values,
        get: async (id) =>
            values.has(id) ? structuredClone(values.get(id)) : undefined,
        put: async (id, value) => {
            values.set(id, structuredClone(value))
        },
        delete: async (id) => {
            values.delete(id)
        },
        keys: async () => [...values.keys()],
    }
}

describe('Secret Access Client key store (mobile)', () => {
    it('keeps keys and the enrollment per Home across restarts', async () => {
        const secrets = memorySecrets()
        const store = createSecretAccessClientKeyStore(secrets)
        const keys = await store.generate()
        assert.equal(await store.load(LAKE), null, 'nothing kept yet')

        await store.save({ keys, enrollment: enrollment(LAKE) })

        const restarted = createSecretAccessClientKeyStore(secrets)
        const record = await signs(restarted, LAKE)
        assert.deepEqual(record.keys.signingKey, keys.signingKey)
        assert.deepEqual(record.keys.encryptionKey, keys.encryptionKey)
        assert.deepEqual(record.enrollment, enrollment(LAKE))
        assert.equal(await restarted.load(CITY), null)
    })

    it('saves a loaded record again with a new identity epoch', async () => {
        const secrets = memorySecrets()
        const first = createSecretAccessClientKeyStore(secrets)
        const keys = await first.generate()
        await first.save({ keys, enrollment: enrollment(LAKE) })

        const restarted = createSecretAccessClientKeyStore(secrets)
        const loaded = await restarted.load(LAKE)
        assert.ok(loaded)
        await restarted.save({
            keys: loaded.keys,
            enrollment: { ...loaded.enrollment, identityEpoch: 3 },
        })

        const again = await signs(
            createSecretAccessClientKeyStore(secrets),
            LAKE
        )
        assert.equal(again.enrollment.identityEpoch, 3)
    })

    it('treats a bearer-token credential, or anything malformed, as not paired', async () => {
        const secrets = memorySecrets()
        secrets.values.set(
            LAKE,
            JSON.stringify({ clientToken: 'nemu_old', baseUrl: 'http://x' })
        )
        secrets.values.set(CITY, '{not json')
        secrets.values.set(
            BARN,
            JSON.stringify({ version: 1, signingSecret: 'short' })
        )
        const store = createSecretAccessClientKeyStore(secrets)

        assert.equal(await store.load(LAKE), null)
        assert.equal(await store.load(CITY), null)
        assert.equal(await store.load(BARN), null)
    })

    it('forgets one Home only', async () => {
        const secrets = memorySecrets()
        const store = createSecretAccessClientKeyStore(secrets)
        for (const id of [LAKE, CITY]) {
            await store.save({
                keys: await store.generate(),
                enrollment: enrollment(id),
            })
        }

        await store.clear(LAKE)

        assert.equal(await store.load(LAKE), null)
        await signs(store, CITY)
    })

    it('refuses keys it did not make', async () => {
        const store = createSecretAccessClientKeyStore(memorySecrets())
        const foreign = await createMemoryAccessClientKeyStore().generate()
        await assert.rejects(
            store.save({ keys: foreign, enrollment: enrollment(LAKE) }),
            /not generated by this store/
        )
    })
})

describe('Staged Access Client keys', () => {
    it('keeps nothing in the target until commit', async () => {
        const target = createMemoryAccessClientKeyStore()
        const staged = stageAccessClientKeys(target)
        const keys = await staged.store.generate()
        await staged.store.save({ keys, enrollment: enrollment(LAKE) })

        assert.equal(await target.load(LAKE), null)
        assert.equal(staged.staged()?.enrollment.controllerId, LAKE)

        await staged.commit()
        assert.deepEqual(
            (await target.load(LAKE))?.keys.signingKey,
            keys.signingKey
        )
    })
})

function holdsX25519Key(value: unknown): boolean {
    if (value instanceof CryptoKey) return value.algorithm.name === 'X25519'
    if (typeof value !== 'object' || value === null) return false
    return Object.values(value).some(holdsX25519Key)
}

/**
 * IndexedDB as iOS Safari 27 runs it: a value holding an X25519 CryptoKey
 * saves without error, then reads back as null. Ed25519 keys survive.
 */
function safariDatabase(): ReturnType<typeof memoryDatabase> {
    const database = memoryDatabase()
    return {
        ...database,
        get: async (id) => {
            const value = await database.get(id)
            return holdsX25519Key(value) ? null : value
        },
    }
}

describe('Web Access Client key store (dashboard)', () => {
    it('keeps non-extractable keys in IndexedDB across page loads', async () => {
        const database = memoryDatabase()
        const persisted: string[] = []
        const storage = {
            persist: async () => {
                persisted.push('persist')
                return true
            },
        }
        const store = createWebAccessClientKeyStore({ database, storage })
        const keys = await store.generate()
        await store.save({ keys, enrollment: enrollment(LAKE) })

        const reloaded = createWebAccessClientKeyStore({ database, storage })
        const record = await signs(reloaded, LAKE)
        assert.deepEqual(record.keys.signingKey, keys.signingKey)
        assert.deepEqual(record.enrollment, enrollment(LAKE))
        assert.deepEqual(persisted, ['persist'], 'asks for persistent storage')

        // What IndexedDB holds: CryptoKeys whose bytes nobody can export.
        const stored = database.values.get(LAKE) as Record<string, unknown>
        for (const field of ['signingPrivateKey', 'encryptionPrivateKey']) {
            const key = stored[field]
            assert.ok(key instanceof CryptoKey, `${field} is a CryptoKey`)
            assert.equal(key.extractable, false)
            await assert.rejects(crypto.subtle.exportKey('pkcs8', key))
        }
    })

    it('saves loaded keys again with a new identity epoch', async () => {
        const database = memoryDatabase()
        const store = createWebAccessClientKeyStore({ database, storage: null })
        await store.save({
            keys: await store.generate(),
            enrollment: enrollment(LAKE),
        })
        const reloaded = createWebAccessClientKeyStore({
            database,
            storage: null,
        })
        const loaded = await reloaded.load(LAKE)
        assert.ok(loaded)

        await reloaded.save({
            keys: loaded.keys,
            enrollment: { ...loaded.enrollment, identityEpoch: 2 },
        })

        assert.equal((await signs(reloaded, LAKE)).enrollment.identityEpoch, 2)
    })

    it('refuses to make keys when Web Crypto lacks Ed25519 or X25519', async () => {
        const noEd25519 = {
            generateKey: async () => {
                throw new DOMException('Ed25519', 'NotSupportedError')
            },
        } as unknown as SubtleCrypto
        const noX25519 = {
            generateKey: async (algorithm: { name: string }) => {
                if (algorithm.name === 'X25519') {
                    throw new DOMException('X25519', 'NotSupportedError')
                }
                return crypto.subtle.generateKey(algorithm, false, [
                    'sign',
                    'verify',
                ])
            },
            exportKey: crypto.subtle.exportKey.bind(crypto.subtle),
        } as unknown as SubtleCrypto
        for (const subtle of [noEd25519, noX25519, null]) {
            const database = memoryDatabase()
            const store = createWebAccessClientKeyStore({
                database,
                subtle,
                storage: null,
            })

            assert.equal(await store.supported(), false)
            await assert.rejects(
                store.generate(),
                (err: unknown) =>
                    err instanceof ApiError &&
                    err.code === UNSUPPORTED_BROWSER_ERROR_CODE
            )
            assert.equal(database.values.size, 0)
        }
    })

    it('reports support on a browser with Web Crypto Ed25519 and X25519', async () => {
        const database = memoryDatabase()
        const store = createWebAccessClientKeyStore({ database, storage: null })
        assert.equal(await store.supported(), true)
        assert.equal(database.values.size, 0, 'the check stores nothing')
    })

    it('reports no support on a browser whose IndexedDB loses X25519 keys', async () => {
        const database = safariDatabase()
        const store = createWebAccessClientKeyStore({ database, storage: null })

        assert.equal(await store.supported(), false)
        assert.equal(database.values.size, 0, 'the check stores nothing')
    })

    it('refuses to save keys that do not read back', async () => {
        const database = safariDatabase()
        const store = createWebAccessClientKeyStore({ database, storage: null })

        await assert.rejects(
            store.save({
                keys: await store.generate(),
                enrollment: enrollment(LAKE),
            }),
            (err: unknown) =>
                err instanceof ApiError &&
                err.code === UNSUPPORTED_BROWSER_ERROR_CODE
        )
        assert.equal(database.values.has(LAKE), false)
    })

    it('loads a record with key bytes from the old fallback as not paired, and clears it', async () => {
        const database = memoryDatabase()
        database.values.set(LAKE, {
            version: 1,
            protection: 'stored-bytes',
            signingPrivateKey: new Uint8Array(32).fill(1),
            encryptionPrivateKey: new Uint8Array(32).fill(2),
            signingKey: new Uint8Array(32).fill(3),
            encryptionKey: new Uint8Array(32).fill(4),
            enrollment: serializeEnrollment(enrollment(LAKE)),
        })
        const store = createWebAccessClientKeyStore({ database, storage: null })

        assert.equal(await store.load(LAKE), null)
        assert.equal(database.values.has(LAKE), false)
    })

    it('drops keys an older build kept for an old random Controller ID on first use', async () => {
        const database = memoryDatabase()
        const older = createWebAccessClientKeyStore({ database, storage: null })
        await older.save({
            keys: await older.generate(),
            enrollment: enrollment(LAKE),
        })
        database.values.set(OLD_FORMAT_ID, database.values.get(LAKE))

        const store = createWebAccessClientKeyStore({ database, storage: null })
        assert.notEqual(await store.load(LAKE), null)

        assert.equal(database.values.has(OLD_FORMAT_ID), false)
        assert.equal(await store.load(OLD_FORMAT_ID), null)
    })

    it('keeps Channel handoff keys across a navigation until their grant is saved', async () => {
        const database = memoryDatabase()
        const pendingDatabase = memoryDatabase()
        const before = createWebAccessClientKeyStore({
            database,
            pendingDatabase,
            storage: null,
        })
        const keys = await before.generate()
        await before.keepPending(LAKE, keys, Date.now() + 60_000)

        const after = createWebAccessClientKeyStore({
            database,
            pendingDatabase,
            storage: null,
        })
        const pending = await after.loadPending(LAKE)
        assert.ok(pending, 'pending keys load after the navigation')
        assert.deepEqual(pending.signingKey, keys.signingKey)
        assert.deepEqual(pending.encryptionKey, keys.encryptionKey)
        for (const field of ['signingPrivateKey', 'encryptionPrivateKey']) {
            const key = (
                pendingDatabase.values.get(LAKE) as Record<string, unknown>
            )[field]
            assert.ok(key instanceof CryptoKey, `${field} is a CryptoKey`)
            assert.equal(key.extractable, false)
        }

        await after.save({ keys: pending, enrollment: enrollment(LAKE) })

        await signs(after, LAKE)
        assert.equal(await after.loadPending(LAKE), null)
        assert.equal(pendingDatabase.values.size, 0)
    })

    it('forgets Channel handoff keys once they expire', async () => {
        const pendingDatabase = memoryDatabase()
        const store = createWebAccessClientKeyStore({
            database: memoryDatabase(),
            pendingDatabase,
            storage: null,
        })
        await store.keepPending(LAKE, await store.generate(), Date.now() - 1)

        assert.equal(await store.loadPending(LAKE), null)
        assert.equal(pendingDatabase.values.size, 0)
    })

    it('clears a Home, and loads a cleared or foreign record as not paired', async () => {
        const database = memoryDatabase()
        const store = createWebAccessClientKeyStore({ database, storage: null })
        await store.save({
            keys: await store.generate(),
            enrollment: enrollment(LAKE),
        })
        database.values.set(CITY, { clientToken: 'nemu_old' })

        await store.clear(LAKE)

        assert.equal(await store.load(LAKE), null)
        assert.equal(await store.load(CITY), null)
    })
})

describe('Platform key stores with local pairing', () => {
    let link: LocalLink | undefined
    afterEach(() => {
        link?.close()
        link = undefined
    })

    const stores: Array<[string, () => AccessClientKeyStore]> = [
        ['mobile', () => createSecretAccessClientKeyStore(memorySecrets())],
        [
            'dashboard',
            () =>
                createWebAccessClientKeyStore({
                    database: memoryDatabase(),
                    storage: null,
                }),
        ],
    ]
    for (const [platform, makeStore] of stores) {
        it(`pairs the ${platform} store over a Local link and keeps a grant for its keys`, async () => {
            const home = new FakePairingController()
            const core = new FakeLinkController({ pairing: home })
            link = new LocalLink(dataChannelPipe(core.connect()))
            const keyStore = makeStore()

            const enrollment = await pairOverLocalLink(link, {
                controllerId: home.controllerId,
                clientLabel: platform,
                getToken: async () => 'user_1',
                keyStore,
            })

            const record = await keyStore.load(home.controllerId)
            assert.ok(record)
            assert.deepEqual(record.enrollment, enrollment)
            const grant = verifyGrant(
                record.enrollment.grant,
                home.controllerId,
                home.signingKey
            )
            assert.deepEqual(grant.signingKey, record.keys.signingKey)
        })
    }
})
