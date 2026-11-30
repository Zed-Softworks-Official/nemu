import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
    discardLegacyClientTokens,
    getRememberedBaseUrl,
    getRememberedControllerId,
    setRememberedBaseUrl,
    setRememberedControllerId,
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

    it('remembers the Home and its LAN address, which are not credentials', () => {
        setRememberedControllerId(HOME_A)
        setRememberedBaseUrl('https://a.lan.nemu.sh:6368/')
        assert.equal(getRememberedControllerId(), HOME_A)
        assert.equal(getRememberedBaseUrl(), 'https://a.lan.nemu.sh:6368')
        assert.deepEqual(storage.keys().sort(), [
            'nemu.controller.baseUrl',
            'nemu.controller.id',
        ])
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
