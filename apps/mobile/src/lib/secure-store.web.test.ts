import { createDevWebStore } from '~/lib/secure-store.web'

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
    const items = new Map<string, string>()
    return {
        getItem: (key) => items.get(key) ?? null,
        setItem: (key, value) => {
            items.set(key, value)
        },
        removeItem: (key) => {
            items.delete(key)
        },
    }
}

describe('the web target’s development store', () => {
    it('reads synchronously what it wrote, across reopening', async () => {
        const storage = memoryStorage()
        const store = createDevWebStore(storage, { dev: true })
        expect(store.getItem('nemu.user_alice.homes')).toBeNull()

        store.setItem('nemu.user_alice.homes', '[]')
        expect(
            createDevWebStore(storage, { dev: true }).getItem(
                'nemu.user_alice.homes'
            )
        ).toBe('[]')

        await store.deleteItemAsync('nemu.user_alice.homes')
        expect(store.getItem('nemu.user_alice.homes')).toBeNull()
    })

    it('refuses to start outside development', () => {
        expect(() =>
            createDevWebStore(memoryStorage(), { dev: false })
        ).toThrow(/development/)
    })
})

describe('credentials on the web target', () => {
    it('keeps the active Home and Home list without the native keychain', () => {
        const storage = memoryStorage()
        jest.isolateModules(() => {
            jest.doMock('~/lib/secure-store', () =>
                jest
                    .requireActual<typeof import('~/lib/secure-store.web')>(
                        '~/lib/secure-store.web'
                    )
                    .createDevWebStore(storage, { dev: true })
            )
            const credentials = jest.requireActual<
                typeof import('~/lib/secure-credential-store')
            >('~/lib/secure-credential-store')
            const lake = `nemu_${'a'.repeat(32)}`

            credentials.createSecureActiveHomeStore('user_alice').set(lake)
            credentials
                .createSecureHomeListStore('user_alice')
                .set([{ controllerId: lake, name: 'Lake' }])

            // Written to the web store, not to the native keychain.
            expect(storage.getItem('nemu.user_alice.active-home')).toBe(lake)
            expect(
                credentials.createSecureActiveHomeStore('user_alice').get()
            ).toBe(lake)
            expect(
                credentials.createSecureHomeListStore('user_alice').get()
            ).toEqual([{ controllerId: lake, name: 'Lake' }])
        })
    })
})
