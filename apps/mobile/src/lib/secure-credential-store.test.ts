import {
    ed25519PublicKey,
    utf8Encode,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import * as SecureStore from 'expo-secure-store'

import {
    createSecureAccessClientKeyStore,
    createSecureHomeSubnetStore,
} from '~/lib/secure-credential-store'

const LAKE = `nemu_${'a'.repeat(32)}`
const CITY = `nemu_${'c'.repeat(32)}`

const reset = (SecureStore as unknown as { __reset: () => void }).__reset

function enrollment(controllerId: string) {
    return {
        controllerId,
        accessClientId: `ac-${controllerId}`,
        membershipId: 'membership',
        grant: 'h.p.s',
        controllerSigningKey: ed25519PublicKey(new Uint8Array(32).fill(3)),
        controllerEncryptionKey: x25519PublicKey(new Uint8Array(32).fill(4)),
    }
}

beforeEach(() => reset())

describe('Access Client keys in the secure store', () => {
    it('keeps keys per Account and per Home', async () => {
        const alice = createSecureAccessClientKeyStore('user_alice')
        const keys = await alice.generate()
        await alice.save({ keys, enrollment: enrollment(LAKE) })

        const reopened = createSecureAccessClientKeyStore('user_alice')
        const record = await reopened.load(LAKE)
        expect(record?.enrollment.accessClientId).toBe(`ac-${LAKE}`)
        expect(record?.keys.signingKey).toEqual(keys.signingKey)
        const signature = await record?.keys.signer.sign(utf8Encode('hi'))
        expect(signature).toHaveLength(64)

        expect(
            await createSecureAccessClientKeyStore('user_bob').load(LAKE)
        ).toBeNull()
        expect(await reopened.load(CITY)).toBeNull()
    })

    it('forgets one Home', async () => {
        const store = createSecureAccessClientKeyStore('user_alice')
        await store.save({
            keys: await store.generate(),
            enrollment: enrollment(LAKE),
        })
        await store.save({
            keys: await store.generate(),
            enrollment: enrollment(CITY),
        })

        await store.clear(LAKE)

        expect(await store.load(LAKE)).toBeNull()
        expect((await store.load(CITY))?.enrollment.controllerId).toBe(CITY)
    })
})

describe('Home subnets in the secure store', () => {
    it('keeps the subnet per Account and per Home across app restarts', () => {
        createSecureHomeSubnetStore('user_alice').set(LAKE, '192.168.1')

        const reopened = createSecureHomeSubnetStore('user_alice')
        expect(reopened.get(LAKE)).toBe('192.168.1')
        expect(reopened.get(CITY)).toBeNull()
        expect(createSecureHomeSubnetStore('user_bob').get(LAKE)).toBeNull()
    })

    it('forgets a Home subnet', () => {
        const store = createSecureHomeSubnetStore('user_alice')
        store.set(LAKE, '192.168.1')
        store.set(CITY, '10.0.0')
        store.clear(LAKE)

        const reopened = createSecureHomeSubnetStore('user_alice')
        expect(reopened.get(LAKE)).toBeNull()
        expect(reopened.get(CITY)).toBe('10.0.0')
    })
})
