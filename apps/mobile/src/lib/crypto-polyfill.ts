import * as Crypto from 'expo-crypto'

type CryptoLike = {
    randomUUID?: () => string
    getRandomValues?: <T extends ArrayBufferView | null>(array: T) => T
}
const target = globalThis as { crypto?: CryptoLike }

const crypto: CryptoLike = target.crypto ?? {}
if (typeof crypto.randomUUID !== 'function') {
    crypto.randomUUID = Crypto.randomUUID
}
if (typeof crypto.getRandomValues !== 'function') {
    crypto.getRandomValues = ((
        array: Parameters<typeof Crypto.getRandomValues>[0]
    ) => Crypto.getRandomValues(array)) as CryptoLike['getRandomValues']
}
if (!target.crypto) target.crypto = crypto
