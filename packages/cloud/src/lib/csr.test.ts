// NEM-122: Convex orders a LAN certificate only for a CSR that names the
// Controller's own hostname and nothing else, with a strong key the
// Controller proved it holds.

import * as x509 from '@peculiar/x509'
import { describe, expect, test } from 'vitest'
import { checkCsr } from './csr'

const HOSTNAME = 'nemu-0123456789abcdef.lan.nemu.sh'
const P256 = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }

async function csr({
    commonName = HOSTNAME,
    dnsNames = [HOSTNAME],
    algorithm = P256 as Algorithm,
    keys,
}: {
    commonName?: string | null
    dnsNames?: string[]
    algorithm?: Algorithm
    keys?: CryptoKeyPair
} = {}) {
    const pair =
        keys ??
        ((await crypto.subtle.generateKey(algorithm, true, [
            'sign',
            'verify',
        ])) as CryptoKeyPair)
    const request = await x509.Pkcs10CertificateRequestGenerator.create({
        ...(commonName === null ? {} : { name: `CN=${commonName}` }),
        keys: pair,
        signingAlgorithm: algorithm,
        extensions: dnsNames.length
            ? [
                  new x509.SubjectAlternativeNameExtension(
                      dnsNames.map((value) => ({ type: 'dns' as const, value }))
                  ),
              ]
            : [],
    })
    return request.toString('pem')
}

describe('Checking a Controller CSR', () => {
    test('a P-256 CSR for the hostname is accepted', async () => {
        expect(await checkCsr(await csr(), HOSTNAME)).toBe('ok')
        expect(await checkCsr(await csr({ commonName: null }), HOSTNAME)).toBe(
            'ok'
        )
    })

    test("a CSR naming another Controller's hostname is refused", async () => {
        const other = 'nemu-fedcba9876543210.lan.nemu.sh'
        expect(
            await checkCsr(
                await csr({ commonName: other, dnsNames: [other] }),
                HOSTNAME
            )
        ).toBe('wrong_hostname')
        expect(
            await checkCsr(await csr({ dnsNames: [HOSTNAME, other] }), HOSTNAME)
        ).toBe('wrong_hostname')
        expect(await checkCsr(await csr({ commonName: other }), HOSTNAME)).toBe(
            'wrong_hostname'
        )
        expect(
            await checkCsr(
                await csr({ commonName: null, dnsNames: [] }),
                HOSTNAME
            )
        ).toBe('wrong_hostname')
    })

    test('a weak or wrong-type key is refused', async () => {
        const rsa1024 = {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: 1024,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256',
        }
        expect(
            await checkCsr(await csr({ algorithm: rsa1024 }), HOSTNAME)
        ).toBe('weak_key')
        const p521 = { name: 'ECDSA', namedCurve: 'P-521', hash: 'SHA-512' }
        expect(await checkCsr(await csr({ algorithm: p521 }), HOSTNAME)).toBe(
            'weak_key'
        )
    })

    test('garbage, and a CSR whose signature does not check, are refused', async () => {
        expect(await checkCsr('not a csr', HOSTNAME)).toBe('malformed')
        const good = new x509.Pkcs10CertificateRequest(await csr())
        const raw = new Uint8Array(good.rawData)
        raw[raw.length - 5] = (raw[raw.length - 5] ?? 0) ^ 0xff
        const tampered = new x509.Pkcs10CertificateRequest(raw).toString('pem')
        expect(await checkCsr(tampered, HOSTNAME)).toBe('bad_signature')
    })
})
