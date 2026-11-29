import * as x509 from '@peculiar/x509'

// The Controller's LAN certificate request (NEM-122). The Controller makes
// its own key pair and sends a CSR; Convex orders the certificate for it and
// never sees the private key. Convex accepts a CSR only when it names the
// Controller's own hostname and nothing else, its key is ECDSA P-256 or
// P-384 or RSA of 2048 bits or more, and its self-signature checks (so the
// sender holds the key).

export type CsrCheck =
    | 'ok'
    | 'malformed'
    | 'wrong_hostname'
    | 'weak_key'
    | 'bad_signature'

const MAX_CSR_LENGTH = 8192
const ACCEPTED_CURVES = new Set(['P-256', 'P-384'])
const MIN_RSA_BITS = 2048

function acceptableKey(algorithm: Algorithm): boolean {
    if (algorithm.name === 'ECDSA') {
        return ACCEPTED_CURVES.has((algorithm as EcKeyAlgorithm).namedCurve)
    }
    if (
        algorithm.name === 'RSASSA-PKCS1-v1_5' ||
        algorithm.name === 'RSA-PSS'
    ) {
        return (algorithm as RsaKeyAlgorithm).modulusLength >= MIN_RSA_BITS
    }
    return false
}

function commonNames(request: x509.Pkcs10CertificateRequest): string[] {
    return request.subjectName.getField('CN')
}

const SUBJECT_ALT_NAME_OID = '2.5.29.17'

function dnsNames(request: x509.Pkcs10CertificateRequest): string[] | null {
    const extension = request.extensions.find(
        (candidate) => candidate.type === SUBJECT_ALT_NAME_OID
    )
    if (!extension) return []
    const names = new x509.SubjectAlternativeNameExtension(extension.rawData)
        .names.items
    if (names.some((name) => name.type !== 'dns')) return null
    return names.map((name) => name.value)
}

/**
 * The SHA-256 of a PEM chain's leaf certificate, hex. The Controller reports
 * the fingerprint of the certificate it has installed.
 */
export async function leafFingerprint(certPem: string): Promise<string | null> {
    const match = certPem.match(
        /-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----/
    )
    if (!match?.[1]) return null
    let der: Uint8Array<ArrayBuffer>
    try {
        der = Uint8Array.from(atob(match[1].replace(/\s/g, '')), (char) =>
            char.charCodeAt(0)
        )
    } catch {
        return null
    }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', der))
    return Array.from(digest, (byte) =>
        byte.toString(16).padStart(2, '0')
    ).join('')
}

export async function checkCsr(
    csrPem: string,
    hostname: string
): Promise<CsrCheck> {
    if (csrPem.length > MAX_CSR_LENGTH) return 'malformed'
    let request: x509.Pkcs10CertificateRequest
    try {
        request = new x509.Pkcs10CertificateRequest(csrPem)
    } catch {
        return 'malformed'
    }

    const names = dnsNames(request)
    const cn = commonNames(request)
    const named = [...(names ?? []), ...cn]
    if (
        names === null ||
        named.length === 0 ||
        named.some((name) => name.toLowerCase() !== hostname)
    ) {
        return 'wrong_hostname'
    }

    let key: CryptoKey
    try {
        key = await request.publicKey.export()
    } catch {
        return 'weak_key'
    }
    if (!acceptableKey(key.algorithm)) return 'weak_key'

    try {
        return (await request.verify()) ? 'ok' : 'bad_signature'
    } catch {
        return 'bad_signature'
    }
}
