import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { parseControl } from './versions.mjs'

const SUITE = 'trixie'

const key = (file, fingerprint) => ({
    keyring: join(import.meta.dirname, file),
    fingerprint,
})

export const ARCHIVE_KEYS = {
    raspberryPi: key(
        'raspberrypi.gpg',
        'CF8A1AF502A2AA2D763BAE7E82B129927FA3303E'
    ),
    docker: key('docker.gpg', '9DC858229FC7DD38854AE2D88D81803C0EBFCD88'),
}

function signedText(inRelease, { keyring, fingerprint }) {
    const { status, error, output } = spawnSync(
        'gpgv',
        ['--status-fd', '3', '--keyring', keyring, '--output', '-'],
        { input: inRelease, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] }
    )
    if (error) throw new Error(`gpgv can't run: ${error.message}`)
    const [, text, log, results] = output.map(String)
    const of = (kind) =>
        results
            .split('\n')
            .filter((line) => line.startsWith(`[GNUPG:] ${kind} `))
    const signers = of('VALIDSIG').map((line) => line.split(' ').at(-1))
    if (
        status !== 0 ||
        signers.length === 0 ||
        signers.length !== of('GOODSIG').length ||
        signers.some((signer) => signer !== fingerprint)
    ) {
        throw new Error(
            `it has no good signature by ${fingerprint}: ${log.trim()}`
        )
    }
    return text
}

function indexHash(inRelease, index, key, now) {
    const [release = {}] = parseControl(signedText(inRelease, key))
    if (![release.Suite, release.Codename].includes(SUITE)) {
        throw new Error(`it is for ${release.Codename ?? release.Suite}`)
    }
    const until = release['Valid-Until']
    if (until && !(Date.parse(until) > now)) {
        throw new Error(`it was valid until ${until}`)
    }
    const hash = release.SHA256?.split('\n')
        .map((line) => line.trim().split(/\s+/))
        .find(([, , path]) => path === index)?.[0]
    if (!/^[0-9a-f]{64}$/.test(hash ?? '')) {
        throw new Error(`it has no SHA-256 of ${index}`)
    }
    return hash
}

export async function readIndex(get, archive, index, key, now) {
    const dist = `${archive}/dists/${SUITE}`
    const inRelease = await get(`${dist}/InRelease`, 'bytes')
    let hash
    try {
        hash = indexHash(inRelease, index, key, now)
    } catch (error) {
        throw new Error(`${dist}/InRelease is refused: ${error.message}`)
    }
    const url = `${dist}/${index}`
    return { url, text: await get(url, 'gunzip', {}, hash) }
}
