import { ARCHIVE_KEYS, readIndex } from './signed-archive.mjs'
import {
    compareDebian,
    compareSemver,
    parseControl,
    upstreamVersion,
    versionLine,
} from './versions.mjs'

const RASPBERRY_PI = 'https://archive.raspberrypi.com/debian'
const DOCKER = 'https://download.docker.com/linux/debian'
const RUGIX = 'https://api.github.com/repos/rugix/rugix'
const BAKERY = 'rugix/rugix-bakery'

export function newestSnapshot(now) {
    const day = new Date(now.getTime() - 86_400_000)
    return `${day.toISOString().slice(0, 10).replaceAll('-', '')}T000000Z`
}

function newest(versions, compare) {
    return versions.sort(compare).at(-1)
}

async function readArchive(get, archive, index, key, now) {
    const { url, text } = await readIndex(get, archive, index, key, now)
    const stanzas = parseControl(text)
    return (name, wanted = () => true) => {
        const found = stanzas.filter((p) => p.Package === name && wanted(p))
        if (found.length === 0) {
            throw new Error(`${name}, pinned in os/lock.json, is not in ${url}`)
        }
        const version = newest(
            found.map((p) => p.Version),
            compareDebian
        )
        const { Filename, SHA256, Depends } = found.find(
            (p) => p.Version === version
        )
        const pin = {
            name,
            version,
            url: `${archive}/${Filename}`,
            sha256: SHA256,
        }
        return { pin, depends: Depends ?? '' }
    }
}

async function raspberryPiPins(get, pins, key, now) {
    const find = await readArchive(
        get,
        RASPBERRY_PI,
        'main/binary-arm64/Packages.gz',
        key,
        now
    )
    const { depends } = find('linux-image-rpi-2712')
    const release = depends.match(/\blinux-image-(\S+-rpi-2712)\b/)?.[1]
    if (!release) {
        throw new Error('linux-image-rpi-2712 depends on no linux-image')
    }
    return pins.map((pin) => {
        const kernel = pin.name.match(/^(linux-(?:base|image))-\d/)
        return find(kernel ? `${kernel[1]}-${release}` : pin.name).pin
    })
}

async function dockerPins(get, pins, hold, key, now) {
    const find = await readArchive(
        get,
        DOCKER,
        'stable/binary-arm64/Packages.gz',
        key,
        now
    )
    return pins.map(({ name, version }) => {
        const line = versionLine(upstreamVersion(version))
        const latest = find(name).pin
        if (versionLine(upstreamVersion(latest.version)) === line) return latest
        hold(name, version, latest.version)
        return find(
            name,
            (p) => versionLine(upstreamVersion(p.Version)) === line
        ).pin
    })
}

async function enginePins(get, pins, hold) {
    const releases = (
        await get(`${RUGIX}/releases?per_page=100`, 'json')
    ).filter((r) => !r.draft && !r.prerelease)
    return pins.map(({ name, version }) => {
        const versions = releases.map((r) => r.tag_name.replace(/^v/, ''))
        const same = versions.filter(
            (v) => versionLine(v) === versionLine(version)
        )
        const latest = newest(versions, compareSemver)
        if (latest && !same.includes(latest)) hold(name, version, latest)
        const chosen = newest(same, compareSemver)
        const asset = releases
            .find((r) => r.tag_name === `v${chosen}`)
            ?.assets.find((a) => a.name === `${name}_${chosen}_arm64.deb`)
        if (!asset?.digest?.startsWith('sha256:')) {
            throw new Error(
                `${name}, pinned in os/lock.json, is not in Rugix ${chosen ?? versionLine(version)}`
            )
        }
        return {
            name,
            version: chosen,
            url: asset.browser_download_url,
            sha256: asset.digest.slice('sha256:'.length),
        }
    })
}

async function newestBakery(get, pinned, hold) {
    const version = pinned.match(/:(v[\d.]+)@/)[1]
    const { token } = await get(
        `https://ghcr.io/token?scope=repository:${BAKERY}:pull`,
        'json'
    )
    const { tags } = await get(
        `https://ghcr.io/v2/${BAKERY}/tags/list?n=10000`,
        'json',
        { authorization: `Bearer ${token}` }
    )
    const versions = tags.filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag))
    const same = versions.filter((v) => versionLine(v) === versionLine(version))
    const latest = newest(versions, compareSemver)
    if (latest && !same.includes(latest)) hold('rugix-bakery', version, latest)
    const chosen = newest(same, compareSemver)
    if (!chosen) {
        throw new Error(
            `rugix-bakery ${version}, pinned in os/lock.json, is not on ghcr.io`
        )
    }
    const digest = await get(
        `https://ghcr.io/v2/${BAKERY}/manifests/${chosen}`,
        'digest',
        {
            authorization: `Bearer ${token}`,
            accept: 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json',
        }
    )
    return `ghcr.io/${BAKERY}:${chosen}@${digest}`
}

export async function newestLock(get, lock, now, keys = ARCHIVE_KEYS) {
    const held = []
    const hold = (name, version, latest) => held.push({ name, version, latest })
    const group = (name) => lock.packages.filter((p) => p.group === name)
    const groups = {
        engine: await enginePins(get, group('engine'), hold),
        pi5: await raspberryPiPins(get, group('pi5'), keys.raspberryPi, now),
        docker: await dockerPins(get, group('docker'), hold, keys.docker, now),
    }
    const taken = { engine: 0, pi5: 0, docker: 0 }
    const packages = lock.packages.map(({ group, name, version }) => {
        const pin = groups[group]?.[taken[group]++]
        if (!pin) throw new Error(`${name} has the unknown group ${group}`)
        if (group !== 'engine' && compareDebian(pin.version, version) < 0) {
            throw new Error(
                `${name} is pinned to ${version} in os/lock.json, and upstream only has the older ${pin.version}`
            )
        }
        return { group, ...pin }
    })
    const bakery = await newestBakery(get, lock.bakery, hold)
    const snapshot = newestSnapshot(now)
    const debianSnapshot =
        snapshot > lock.debianSnapshot ? snapshot : lock.debianSnapshot
    return { lock: { ...lock, debianSnapshot, bakery, packages }, held }
}
