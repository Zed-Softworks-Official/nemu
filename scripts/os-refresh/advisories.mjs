import { gunzipSync } from 'node:zlib'
import { debFiles, tarFiles, unxz } from './archives.mjs'
import {
    compareDebian,
    compareSemver,
    upstreamVersion,
    versionLine,
} from './versions.mjs'

const TRACKER = 'https://security-tracker.debian.org/tracker'
const KERNEL =
    'https://git.kernel.org/pub/scm/linux/security/vulns.git/snapshot/vulns-master.tar.gz'
const EXPLOITED =
    'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json'
const CVE = /^CVE-\d{4}-\d{4,}$/
const VECTOR = /^CVSS:[\d.]+(\/[A-Za-z]+:[A-Za-z]+)+$/

const cveUrl = (id) => `https://www.cve.org/CVERecord?id=${id}`

const advisory = (fields) => ({
    ratings: [],
    others: [],
    exploited: [],
    needsRecord: false,
    ...fields,
})

export function reachable({ vector }) {
    return /\/AV:[NA]\//.test(vector ?? '') && /\/PR:N\//.test(vector)
}

export function verdict({ ratings, exploited }) {
    if (exploited.length > 0 || ratings.some(reachable)) return 'urgent'
    return ratings.some((r) => r.vector) ? 'rated' : 'judge'
}

function sourcesOf(packages) {
    const sources = new Map()
    for (const { Package, Version, Source } of packages) {
        const [, name, version] = (Source ?? Package).match(
            /^(\S+)(?: \((.+)\))?$/
        )
        const source = sources.get(name) ?? { names: [] }
        source.names.push(Package)
        source.version = version ?? Version
        sources.set(name, source)
    }
    return sources
}

export function debianAdvisories(tracker, before, after) {
    const old = sourcesOf(before)
    const found = []
    for (const [name, { names, version }] of sourcesOf(after)) {
        const from = old.get(name)?.version
        if (!from || compareDebian(from, version) >= 0) continue
        for (const [id, entry] of Object.entries(tracker[name] ?? {})) {
            const { status, fixed_version, urgency } =
                entry.releases.trixie ?? {}
            if (
                status !== 'resolved' ||
                compareDebian(from, fixed_version) >= 0 ||
                compareDebian(fixed_version, version) > 0
            ) {
                continue
            }
            const says =
                urgency && urgency !== 'not yet assigned'
                    ? [{ by: 'Debian', text: urgency }]
                    : []
            found.push(
                advisory({
                    id,
                    url: `${TRACKER}/${encodeURIComponent(id)}`,
                    packages: names,
                    title: entry.description ?? '',
                    ratings: says,
                    needsRecord: CVE.test(id),
                })
            )
        }
    }
    return found
}

const VERSION = /v?\d+\.\d+\.\d+(?:-[\w.]+)?/g

export function fixes({ vulnerabilities }, from, to) {
    return vulnerabilities.some((v) => {
        const patched = (v.patched_versions ?? '').match(VERSION) ?? []
        const starts = [
            ...(v.vulnerable_version_range ?? '').matchAll(
                />=?\s*(v?\d[\w.-]*)/g
            ),
        ].map(([, version]) => version)
        if (
            starts.length > 0 &&
            starts.every((s) => compareSemver(s, from) > 0)
        )
            return false
        const branch = (version) =>
            version.replace(/^v/, '').split('.').slice(0, 2).join('.')
        const own = patched.filter((p) => branch(p) === branch(from))
        return (own.length > 0 ? own : patched).some(
            (p) => compareSemver(from, p) < 0 && compareSemver(p, to) <= 0
        )
    })
}

async function githubAdvisories(get, repo, names, from, to) {
    if (compareSemver(from, to) >= 0) return []
    const all = await get(
        `https://api.github.com/repos/${repo}/security-advisories?per_page=100&state=published`,
        'json'
    )
    return all
        .filter((a) => !a.withdrawn_at && fixes(a, from, to))
        .map((a) => {
            const vectors = [
                a.cvss_severities?.cvss_v4?.vector_string,
                a.cvss?.vector_string,
            ].filter((v) => VECTOR.test(v ?? ''))
            const text = a.severity ?? 'no severity'
            return advisory({
                id: a.cve_id ?? a.ghsa_id,
                url: `https://github.com/${repo}/security/advisories/${a.ghsa_id}`,
                packages: names,
                title: a.summary,
                ratings:
                    vectors.length > 0
                        ? vectors.map((vector) => ({ by: repo, text, vector }))
                        : [{ by: repo, text }],
                needsRecord: Boolean(a.cve_id),
            })
        })
}

export function releaseNoteAdvisories(notes, from, to) {
    const found = []
    for (const release of notes.split(/^## /m).slice(1)) {
        const version = release.match(/^\d+\.\d+\.\d+/)?.[0]
        if (
            !version ||
            compareSemver(from, version) >= 0 ||
            compareSemver(version, to) > 0
        )
            continue
        const security = release.match(
            /^### Security\n([\s\S]*?)(?=^### |$(?![\s\S]))/m
        )
        for (const item of (security?.[1] ?? '').split(/^\s*- /m)) {
            const cves = [...new Set(item.match(/CVE-\d{4}-\d{4,}/g))]
            const links = [
                ...new Set(
                    item.match(
                        /https:\/\/github\.com\/(?:advisories|[\w.-]+\/[\w.-]+\/security\/advisories)\/GHSA(?:-[a-z0-9]{4}){3}/g
                    )
                ),
            ]
            const ids =
                cves.length > 0 ? cves : links.map((l) => l.split('/').at(-1))
            ids.forEach((id, i) => {
                found.push(
                    advisory({
                        id,
                        url: links[i] ?? cveUrl(id),
                        packages: ['docker-ce'],
                        title: item
                            .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
                            .replaceAll('*', ''),
                        needsRecord: CVE.test(id),
                    })
                )
            })
        }
    }
    return found
}

async function dockerAdvisories(get, before, after) {
    const move = (name) => [
        upstreamVersion(before.get(name)),
        upstreamVersion(after.get(name)),
    ]
    const [engineFrom, engineTo] = move('docker-ce')
    const [containerdFrom, containerdTo] = move('containerd.io')
    const runc = async (containerd) =>
        (
            await get(
                `https://raw.githubusercontent.com/containerd/containerd/v${containerd}/script/setup/runc-version`,
                'text'
            )
        ).trim()
    const [runcFrom, runcTo] =
        containerdFrom === containerdTo
            ? ['0', '0']
            : await Promise.all([runc(containerdFrom), runc(containerdTo)])
    const notes =
        engineFrom === engineTo
            ? ''
            : await get(
                  `https://raw.githubusercontent.com/docker/docs/main/content/manuals/engine/release-notes/${versionLine(engineTo)}.md`,
                  'text'
              )
    return [
        ...(
            await Promise.all([
                githubAdvisories(
                    get,
                    'moby/moby',
                    ['docker-ce'],
                    engineFrom,
                    engineTo
                ),
                githubAdvisories(
                    get,
                    'docker/cli',
                    ['docker-ce-cli'],
                    ...move('docker-ce-cli')
                ),
                githubAdvisories(
                    get,
                    'docker/compose',
                    ['docker-compose-plugin'],
                    ...move('docker-compose-plugin')
                ),
                githubAdvisories(
                    get,
                    'containerd/containerd',
                    ['containerd.io'],
                    containerdFrom,
                    containerdTo
                ),
                githubAdvisories(
                    get,
                    'opencontainers/runc',
                    ['containerd.io (runc)'],
                    runcFrom,
                    runcTo
                ),
            ])
        ).flat(),
        ...releaseNoteAdvisories(notes, engineFrom, engineTo),
    ]
}

export function kernelAffected({ versions, defaultStatus }, kernel) {
    for (const { version, lessThan, lessThanOrEqual, status } of versions) {
        const inside = lessThan
            ? compareSemver(version, kernel) <= 0 &&
              compareSemver(kernel, lessThan) < 0
            : lessThanOrEqual
              ? compareSemver(version, kernel) <= 0 &&
                (lessThanOrEqual === '*' ||
                    (lessThanOrEqual.endsWith('.*')
                        ? kernel.startsWith(lessThanOrEqual.slice(0, -1))
                        : compareSemver(kernel, lessThanOrEqual) <= 0))
              : version === kernel
        if (inside) return status === 'affected'
    }
    return defaultStatus === 'affected'
}

export function kernelAdvisories(records, compiled, from, to) {
    const found = []
    let notCompiled = 0
    for (const { containers, cveMetadata } of records) {
        const { affected, title, metrics = [] } = containers.cna
        const ranges = affected.find(
            (a) =>
                a.versions && !a.versions.some((v) => v.versionType === 'git')
        )
        if (
            !ranges ||
            !kernelAffected(ranges, from) ||
            kernelAffected(ranges, to)
        )
            continue
        const files = ranges.programFiles ?? []
        const built = compiled ? files.filter((f) => compiled.has(f)) : files
        if (files.length > 0 && built.length === 0) {
            notCompiled++
            continue
        }
        const file = built[0] ?? 'file not named'
        found.push(
            advisory({
                id: cveMetadata.cveId,
                url: cveUrl(cveMetadata.cveId),
                packages: [`Linux, ${file}`],
                title,
                ratings: readMetrics('the kernel project', metrics),
            })
        )
    }
    return { found, notCompiled }
}

function readMetrics(by, metrics) {
    return metrics.flatMap((metric) =>
        Object.entries(metric).flatMap(([kind, value]) => {
            if (kind.startsWith('cvss') && VECTOR.test(value.vectorString))
                return [
                    {
                        by,
                        text: value.baseSeverity,
                        vector: value.vectorString,
                    },
                ]
            const text = kind === 'other' && value.content?.text
            return typeof text === 'string' ? [{ by, text }] : []
        })
    )
}

export function addRecord(found, record) {
    const { cna, adp = [] } = record.containers
    const by = cna.providerMetadata?.shortName ?? 'the CVE record'
    const known = new Set(found.ratings.map((r) => r.vector))
    found.ratings.push(
        ...readMetrics(by, cna.metrics ?? []).filter(
            (r) => !r.vector || !known.has(r.vector)
        )
    )
    if (cna.title) found.title = cna.title
    for (const { metrics = [], providerMetadata } of adp) {
        if (providerMetadata?.shortName !== 'CISA-ADP') continue
        found.others.push(...readMetrics('CISA', metrics))
        const active = metrics.some((m) =>
            m.other?.content?.options?.some((o) => o.Exploitation === 'active')
        )
        if (active) found.exploited.push('CISA, in the CVE record')
    }
}

async function readRecords(get, advisories) {
    const queue = advisories.filter((a) => a.needsRecord)
    const worker = async () => {
        for (let next = queue.pop(); next; next = queue.pop()) {
            const record = await get(
                `https://cveawg.mitre.org/api/cve/${next.id}`,
                'json-or-missing'
            )
            if (record) addRecord(next, record)
        }
    }
    await Promise.all(Array.from({ length: 8 }, worker))
}

function changelogSince(files, from) {
    const file = files.find(({ name }) => name.endsWith('/changelog.Debian.gz'))
    const entries = gunzipSync(file.data)
        .toString()
        .split(/\n(?=\S+ \([^)]+\) )/)
    return entries
        .filter((e) => compareDebian(e.match(/^\S+ \(([^)]+)\)/)[1], from) > 0)
        .join('\n')
        .trim()
}

async function raspberryPiAdvisories(get, before, pins) {
    const kernel = pins.find((p) => p.name.startsWith('linux-image-'))
    const moved = pins.filter(
        (p) => p.group === 'pi5' && before.get(p.name) !== p.version
    )
    const changelogs = []
    const named = []
    for (const pin of moved) {
        if (pin.name.startsWith('linux-')) continue
        const files = [...debFiles(await get(pin.url, 'bytes', {}, pin.sha256))]
        const text = changelogSince(files, before.get(pin.name))
        changelogs.push({ name: pin.name, text })
        for (const id of new Set(text.match(/CVE-\d{4}-\d{4,}/g))) {
            named.push(
                advisory({
                    id,
                    url: cveUrl(id),
                    packages: [pin.name],
                    title: '',
                    needsRecord: true,
                })
            )
        }
    }
    const old = [...before].find(([name]) => name.startsWith('linux-image-'))
    const from = upstreamVersion(old[1])
    const to = upstreamVersion(kernel.version)
    if (compareSemver(from, to) >= 0)
        return {
            changelogs,
            found: named,
            kernel: { from, to, notCompiled: 0 },
        }
    const [deb, archive] = await Promise.all([
        get(kernel.url, 'bytes', {}, kernel.sha256),
        get(KERNEL, 'gunzip-bytes'),
    ])
    const list = debFiles(deb).find(({ name }) =>
        name.endsWith('/compiled-files.xz')
    )
    const compiled =
        list && new Set(unxz(list.data).toString().split('\n').filter(Boolean))
    const records = tarFiles(archive)
        .filter(({ name }) => /\/cve\/published\/\d+\/[^/]+\.json$/.test(name))
        .map(({ data }) => JSON.parse(data))
    const { found, notCompiled } = kernelAdvisories(records, compiled, from, to)
    return {
        changelogs,
        found: [...named, ...found],
        kernel: { from, to, notCompiled, filtered: Boolean(compiled) },
    }
}

function merge(advisories) {
    const byId = new Map()
    for (const next of advisories) {
        const known = byId.get(next.id)
        if (!known) {
            byId.set(next.id, next)
            continue
        }
        known.packages = [...new Set([...known.packages, ...next.packages])]
        known.ratings.push(...next.ratings)
        known.needsRecord ||= next.needsRecord
    }
    return [...byId.values()]
}

export async function fixedAdvisories(get, before, after) {
    const versions = ({ lock }) =>
        new Map(lock.packages.map((p) => [p.name, p.version]))
    const pinned = new Set(
        [...before.lock.packages, ...after.lock.packages].map((p) => p.name)
    )
    const debian = ({ packages }) =>
        packages.filter((p) => !pinned.has(p.Package))
    const old = versions(before)
    const now = versions(after)
    const engine = 'rugix-ctrl-musl'
    const [tracker, docker, pi, rugix, known] = await Promise.all([
        get(`${TRACKER}/data/json`, 'json'),
        dockerAdvisories(get, old, now),
        raspberryPiAdvisories(get, old, after.lock.packages),
        githubAdvisories(
            get,
            'rugix/rugix',
            [engine],
            old.get(engine),
            now.get(engine)
        ),
        get(EXPLOITED, 'json'),
    ])
    const advisories = merge([
        ...docker,
        ...rugix,
        ...debianAdvisories(tracker, debian(before), debian(after)),
        ...pi.found,
    ])
    await readRecords(get, advisories)
    const exploited = new Set(known.vulnerabilities.map((v) => v.cveID))
    for (const found of advisories) {
        if (exploited.has(found.id))
            found.exploited.push(
                "CISA's catalogue of exploited vulnerabilities"
            )
    }
    return { advisories, changelogs: pi.changelogs, kernel: pi.kernel }
}
