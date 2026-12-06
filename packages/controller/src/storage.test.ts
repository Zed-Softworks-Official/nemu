import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
    discardLegacyClientTokens,
    getRememberedControllerId,
    setRememberedControllerId,
    webBackupKeySeenStore,
} from './storage.ts'

class MemoryStorage {
    private readonly items = new Map<string, string>()
    get length(): number {
        return this.items.size
    }
    key(index: number): string | null {
        return [...this.items.keys()][index] ?? null
    }
    getItem(key: string): string | null {
        return this.items.get(key) ?? null
    }
    setItem(key: string, value: string): void {
        this.items.set(key, value)
    }
    removeItem(key: string): void {
        this.items.delete(key)
    }
    keys(): string[] {
        return [...this.items.keys()]
    }
}

const HOME_A = `nemu_${'a'.repeat(32)}`

const globals = globalThis as { window?: unknown; localStorage?: unknown }

describe('the remembered Home', () => {
    let storage: MemoryStorage
    beforeEach(() => {
        storage = new MemoryStorage()
        globals.window = {}
        globals.localStorage = storage
    })
    afterEach(() => {
        delete globals.window
        delete globals.localStorage
    })

    it('remembers the Home, which is not a credential', () => {
        setRememberedControllerId(HOME_A)
        assert.equal(getRememberedControllerId(), HOME_A)
        assert.deepEqual(storage.keys(), ['nemu.controller.id'])
    })

    it('forgets every bearer token an alpha build left, and keeps the Home', () => {
        setRememberedControllerId(HOME_A)
        storage.setItem('nemu.controller.clientToken', 'token-a')
        storage.setItem(
            'nemu.controller.credential.home-a',
            JSON.stringify({ clientToken: 'token-a' })
        )
        storage.setItem(
            'nemu.controller.credential.home-b',
            JSON.stringify({ clientToken: 'token-b' })
        )

        discardLegacyClientTokens()

        assert.deepEqual(storage.keys(), ['nemu.controller.id'])
        assert.equal(getRememberedControllerId(), HOME_A)
    })

    it('forgets a Home remembered by an old random Controller ID', () => {
        storage.setItem('nemu.controller.id', 'nemu_0123456789abcdef')

        assert.equal(getRememberedControllerId(), null)
        assert.deepEqual(storage.keys(), [])
    })

    it('does nothing without browser storage', () => {
        delete globals.window
        delete globals.localStorage
        discardLegacyClientTokens()
        assert.equal(getRememberedControllerId(), null)
    })
})

describe('the Backup key generation this browser saw', () => {
    beforeEach(() => {
        globals.window = {}
        globals.localStorage = new MemoryStorage()
    })
    afterEach(() => {
        delete globals.window
        delete globals.localStorage
    })

    it('keeps each Home’s generation across page loads, and none for junk', () => {
        webBackupKeySeenStore().save(HOME_A, 3)
        assert.equal(webBackupKeySeenStore().load(HOME_A), 3)
        assert.equal(webBackupKeySeenStore().load('other-home'), null)
        ;(globals.localStorage as MemoryStorage).setItem(
            `nemu.controller.backupKeySeen.${HOME_A}`,
            'junk'
        )
        assert.equal(webBackupKeySeenStore().load(HOME_A), null)
    })
})
