import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'

const ATTEMPTS = 4
const TIMEOUT_MS = 300_000

const readers = {
    json: (bytes) => JSON.parse(bytes),
    text: (bytes) => bytes.toString(),
    bytes: (bytes) => bytes,
    gunzip: (bytes) => gunzipSync(bytes).toString(),
    'gunzip-bytes': (bytes) => gunzipSync(bytes),
}

export async function get(url, as, headers = {}, sha256) {
    const token = new URL(url).host === 'api.github.com' && process.env.GH_TOKEN
    for (let attempt = 1; ; attempt++) {
        try {
            const response = await fetch(url, {
                method: as === 'digest' ? 'HEAD' : 'GET',
                headers: {
                    'user-agent': 'node',
                    ...(token ? { authorization: `Bearer ${token}` } : {}),
                    ...headers,
                },
                signal: AbortSignal.timeout(TIMEOUT_MS),
            })
            if (as === 'json-or-missing' && response.status === 404) return null
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            if (as === 'digest') {
                const digest = response.headers.get('docker-content-digest')
                if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? ''))
                    throw new Error('no digest in the answer')
                return digest
            }
            const bytes = Buffer.from(await response.arrayBuffer())
            const got = createHash('sha256').update(bytes).digest('hex')
            if (sha256 && got !== sha256)
                throw new Error(`SHA-256 is ${got}, not ${sha256}`)
            return (readers[as] ?? readers.json)(bytes)
        } catch (error) {
            if (attempt === ATTEMPTS)
                throw new Error(`can't read ${url}: ${error.message}`)
            await new Promise((done) => setTimeout(done, attempt * 5_000))
        }
    }
}
