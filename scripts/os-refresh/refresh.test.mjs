import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { gzipSync } from 'node:zlib'
import {
    fixedAdvisories,
    fixes,
    kernelAdvisories,
    kernelAffected,
    reachable,
    releaseNoteAdvisories,
    verdict,
} from './advisories.mjs'
import { describe as describeRefresh, quote } from './body.mjs'
import { newestLock, newestSnapshot } from './upstream.mjs'
import { compareDebian, compareSemver, parseControl } from './versions.mjs'

const NOW = new Date('2026-12-30T10:00:00Z')

function run(command, args, options) {
    const { status, stdout, stderr } = spawnSync(command, args, options)
    assert.equal(status, 0, String(stderr))
    return stdout
}

function tar(files) {
    const dir = mkdtempSync(join(tmpdir(), 'os-refresh-'))
    for (const [name, data] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true })
        writeFileSync(join(dir, name), data)
    }
    return run('tar', ['-cf', '-', '-C', dir, '.'], {
        env: { ...process.env, COPYFILE_DISABLE: '1' },
    })
}

const xz = (input) => run('xz', ['-c'], { input })

function deb(files) {
    const member = (name, data) => {
        const header = `${name.padEnd(16)}${'0'.padEnd(12)}${'0'.padEnd(6)}${'0'.padEnd(6)}${'100644'.padEnd(8)}${String(data.length).padEnd(10)}\`\n`
        return Buffer.concat([
            Buffer.from(header),
            data,
            Buffer.alloc(data.length % 2, '\n'),
        ])
    }
    return Buffer.concat([
        Buffer.from('!<arch>\n'),
        member('debian-binary', Buffer.from('2.0')),
        member('data.tar.xz', xz(tar(files))),
    ])
}

const pin = (group, name, version) => ({
    group,
    name,
    version,
    url: `https://old/${name}`,
    sha256: 'old',
})

const lock = {
    debianSnapshot: '20261101T000000Z',
    bakery: 'ghcr.io/rugix/rugix-bakery:v0.9.5@sha256:old',
    packages: [
        pin('engine', 'rugix-ctrl-musl', '1.3.0'),
        pin('pi5', 'raspi-firmware', '1:1.20260907-1'),
        pin('pi5', 'linux-image-6.18.60+rpt-rpi-2712', '1:6.18.60-1+rpt1'),
        pin('docker', 'containerd.io', '2.4.1-1~debian.13~trixie'),
        pin('docker', 'docker-ce-cli', '5:29.9.3-1~debian.13~trixie'),
        pin('docker', 'docker-ce', '5:29.9.3-1~debian.13~trixie'),
        pin('docker', 'docker-compose-plugin', '5.8.1-1~debian.13~trixie'),
    ],
}

const stanza = (Package, Version, more = {}) =>
    Object.entries({
        Package,
        Version,
        Filename: `pool/${Package}_${Version}.deb`,
        SHA256: `sha-${Version}`,
        ...more,
    })
        .map(([key, value]) => `${key}: ${value}`)
        .join('\n')

const RPI = [
    stanza('raspi-firmware', '1:1.20260915-1'),
    stanza('raspi-firmware', '1:1.20260907-1'),
    stanza('linux-image-rpi-2712', '1:6.18.65-1+rpt1', {
        Depends:
            'linux-base-rpi-2712 (= 1:6.18.65-1+rpt1), linux-image-6.18.65+rpt-rpi-2712 (= 1:6.18.65-1+rpt1)',
    }),
    stanza('linux-image-6.18.60+rpt-rpi-2712', '1:6.18.60-1+rpt1'),
    stanza('linux-image-6.18.65+rpt-rpi-2712', '1:6.18.65-1+rpt1'),
]
const DOCKER = [
    stanza('containerd.io', '2.4.3-1~debian.13~trixie'),
    stanza('docker-ce', '5:29.10.2-1~debian.13~trixie'),
    stanza('docker-ce', '5:29.9.3-1~debian.13~trixie'),
    stanza('docker-ce', '5:30.0.0-1~debian.13~trixie'),
    stanza('docker-ce-cli', '5:29.10.2-1~debian.13~trixie'),
    stanza('docker-compose-plugin', '5.8.1-1~debian.13~trixie'),
]

const rugixRelease = (version, prerelease = false) => ({
    tag_name: `v${version}`,
    draft: false,
    prerelease,
    assets: [
        {
            name: `rugix-ctrl-musl_${version}_arm64.deb`,
            digest: `sha256:${version}`,
            browser_download_url: `https://github.com/rugix/${version}.deb`,
        },
    ],
})

const kernelRecord = (cveId, programFiles, versions, vector) => ({
    cveMetadata: { cveId },
    containers: {
        cna: {
            title: `fix in ${programFiles[0]}`,
            affected: [
                {
                    versions: [
                        { version: 'aa', lessThan: 'bb', versionType: 'git' },
                    ],
                },
                { defaultStatus: 'affected', programFiles, versions },
            ],
            metrics: vector && [
                { cvssV3_1: { baseSeverity: 'HIGH', vectorString: vector } },
            ],
        },
    },
})
const FIXED_IN_6_18_63 = [
    { version: '6.1', status: 'affected' },
    { version: '0', lessThan: '6.1', status: 'unaffected' },
    { version: '6.18.63', lessThanOrEqual: '6.18.*', status: 'unaffected' },
    { version: '7.2', lessThanOrEqual: '*', status: 'unaffected' },
]
const NETWORK = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'
const LOCAL = 'CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H'
const RECORDS = [
    kernelRecord('CVE-2026-1001', ['net/a.c'], FIXED_IN_6_18_63, NETWORK),
    kernelRecord(
        'CVE-2026-1002',
        ['net/not-built.c'],
        FIXED_IN_6_18_63,
        NETWORK
    ),
    kernelRecord('CVE-2026-1003', ['fs/b.c'], FIXED_IN_6_18_63),
]

const cve = (cna, adp) => ({ containers: { cna, adp } })
const trixie = (fixed_version, more = {}) => ({
    description: 'long description',
    releases: {
        trixie: {
            status: 'resolved',
            urgency: 'not yet assigned',
            fixed_version,
            ...more,
        },
    },
})

const upstream = {
    'https://archive.raspberrypi.com/debian/dists/trixie/main/binary-arm64/Packages.gz':
        RPI.join('\n\n'),
    'https://download.docker.com/linux/debian/dists/trixie/stable/binary-arm64/Packages.gz':
        DOCKER.join('\n\n'),
    'https://api.github.com/repos/rugix/rugix/releases?per_page=100': [
        rugixRelease('1.6.0-dev.1', true),
        rugixRelease('1.5.1'),
        rugixRelease('1.3.0'),
    ],
    'https://ghcr.io/token?scope=repository:rugix/rugix-bakery:pull': {
        token: 't',
    },
    'https://ghcr.io/v2/rugix/rugix-bakery/tags/list?n=10000': {
        tags: ['v0.9', 'v0.9.6', 'v0.9.10', 'v0.10.0', 'main'],
    },
    'https://ghcr.io/v2/rugix/rugix-bakery/manifests/v0.9.10': 'sha256:new',
    'https://security-tracker.debian.org/tracker/data/json': {
        openssl: {
            'CVE-2026-2001': trixie('3.5.7-1~deb13u3'),
            'CVE-2026-2002': trixie('3.5.7-1~deb13u2'),
            'CVE-2026-2003': trixie('3.5.10-1~deb13u1'),
            'CVE-2026-2004': trixie('0'),
            'CVE-2026-2005': trixie(undefined, { status: 'open' }),
            'CVE-2026-2006': trixie('3.5.7-1~deb13u3', { urgency: 'low' }),
        },
    },
    'https://cveawg.mitre.org/api/cve/CVE-2026-2001': cve(
        {
            title: 'Heap overflow',
            providerMetadata: { shortName: 'openssl' },
            metrics: [{ other: { content: { text: 'Low' } } }],
        },
        [
            {
                providerMetadata: { shortName: 'CISA-ADP' },
                metrics: [
                    {
                        cvssV3_1: {
                            baseSeverity: 'HIGH',
                            vectorString: NETWORK,
                        },
                    },
                ],
            },
        ]
    ),
    'https://cveawg.mitre.org/api/cve/CVE-2026-2006': null,
    'https://cveawg.mitre.org/api/cve/CVE-2026-3001': cve({
        providerMetadata: { shortName: 'GitHub_M' },
        metrics: [{ cvssV3_1: { baseSeverity: 'HIGH', vectorString: LOCAL } }],
    }),
    'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json':
        { vulnerabilities: [{ cveID: 'CVE-2026-2006' }] },
    'https://raw.githubusercontent.com/docker/docs/main/content/manuals/engine/release-notes/29.md': `# Engine
## 29.10.2

### Security

- **CVE-2026-3001** Fix a thing. [GHSA-aaaa-bbbb-cccc](https://github.com/moby/sys/security/advisories/GHSA-aaaa-bbbb-cccc).
- Update Go.

### Bug fixes

- Mentions CVE-2026-9999 in passing.

## 29.9.3

### Security

- **CVE-2026-3000** Older.
`,
    'https://raw.githubusercontent.com/containerd/containerd/v2.4.1/script/setup/runc-version':
        'v1.4.2\n',
    'https://raw.githubusercontent.com/containerd/containerd/v2.4.3/script/setup/runc-version':
        'v1.5.3\n',
    'pool/raspi-firmware_1:1.20260915-1.deb': deb({
        'usr/share/doc/raspi-firmware/changelog.Debian.gz': gzipSync(
            `raspi-firmware (1:1.20260915-1) trixie; urgency=medium

  * Fix CVE-2026-4001, reported by @someone

raspi-firmware (1:1.20260907-1) trixie; urgency=medium

  * Fix CVE-2026-4000
`
        ),
    }),
    'https://cveawg.mitre.org/api/cve/CVE-2026-4001': null,
    'pool/linux-image-6.18.65+rpt-rpi-2712_1:6.18.65-1+rpt1.deb': deb({
        'usr/lib/modules/6.18.65/compiled-files.xz': xz('net/a.c\nfs/b.c\n'),
    }),
    'https://git.kernel.org/pub/scm/linux/security/vulns.git/snapshot/vulns-master.tar.gz':
        tar(
            Object.fromEntries(
                RECORDS.map((record) => [
                    `vulns-master/cve/published/2026/${record.cveMetadata.cveId}.json`,
                    JSON.stringify(record),
                ])
            )
        ),
}

const NO_ADVISORIES = /repos\/[\w.-]+\/[\w.-]+\/security-advisories/
function getFrom(answers) {
    return async (url) => {
        const key = url.replace(
            'https://archive.raspberrypi.com/debian/pool',
            'pool'
        )
        if (key in answers) return answers[key]
        if (NO_ADVISORIES.test(url)) return []
        throw new Error(`not in the fixtures: ${url}`)
    }
}
const get = getFrom(upstream)

const packages = (version, extra = []) =>
    parseControl(
        [
            stanza('libssl3t64', version, { Source: 'openssl' }),
            stanza('bash', '5.2-2+b9', { Source: 'bash (5.2-2)' }),
            ...extra,
        ].join('\n\n')
    )

describe('versions', () => {
    it('orders Debian versions as dpkg does', () => {
        const sorted = [
            '1.0~rc1-1',
            '1.0-1',
            '1.0-1+b1',
            '1.0-1+deb13u1',
            '1.0-1+deb13u10',
            '1.0.1-1',
            '1.10-1',
            '1:0.1-1',
        ]
        assert.deepEqual([...sorted].reverse().sort(compareDebian), sorted)
        assert.equal(compareDebian('1.0-1', '0:1.0-1'), 0)
        assert.ok(compareDebian('1:20260519-1~bpo13+1', '1:20260519-1') < 0)
        assert.ok(compareDebian('0', '3.5.7-1') < 0)
    })

    it('puts a pre-release before its release', () => {
        const sorted = ['v1.5.0-rc.2', '1.5.0-rc.10', '1.5.0', 'v1.10.0']
        assert.deepEqual([...sorted].reverse().sort(compareSemver), sorted)
    })
})

describe('the new lock', () => {
    it('takes the newest of everything, a day behind Debian', async () => {
        const { lock: moved, held } = await newestLock(get, lock, NOW)
        assert.equal(moved.debianSnapshot, '20261229T000000Z')
        assert.equal(
            moved.bakery,
            'ghcr.io/rugix/rugix-bakery:v0.9.10@sha256:new'
        )
        assert.deepEqual(
            moved.packages.map((p) => [p.name, p.version]),
            [
                ['rugix-ctrl-musl', '1.5.1'],
                ['raspi-firmware', '1:1.20260915-1'],
                ['linux-image-6.18.65+rpt-rpi-2712', '1:6.18.65-1+rpt1'],
                ['containerd.io', '2.4.3-1~debian.13~trixie'],
                ['docker-ce-cli', '5:29.10.2-1~debian.13~trixie'],
                ['docker-ce', '5:29.10.2-1~debian.13~trixie'],
                ['docker-compose-plugin', '5.8.1-1~debian.13~trixie'],
            ]
        )
        assert.equal(moved.packages[0].sha256, '1.5.1')
        assert.deepEqual(
            held.map((h) => [h.name, h.latest]),
            [
                ['docker-ce', '5:30.0.0-1~debian.13~trixie'],
                ['rugix-bakery', 'v0.10.0'],
            ]
        )
    })

    it('is always at least a day behind', () => {
        assert.equal(
            newestSnapshot(new Date('2026-12-30T00:00:01Z')),
            '20261229T000000Z'
        )
    })

    it('names a package that upstream no longer has', async () => {
        const without = getFrom({
            ...upstream,
            'https://archive.raspberrypi.com/debian/dists/trixie/main/binary-arm64/Packages.gz':
                RPI.slice(2).join('\n\n'),
        })
        await assert.rejects(
            newestLock(without, lock, NOW),
            /^Error: raspi-firmware, pinned in os\/lock\.json, is not in https:\/\/archive\.raspberrypi\.com/
        )
    })
})

describe('advisories', () => {
    it('finds what a move fixes, and who says how bad it is', async () => {
        const { lock: moved } = await newestLock(get, lock, NOW)
        const { advisories, changelogs, kernel } = await fixedAdvisories(
            get,
            { lock, packages: packages('3.5.7-1~deb13u2') },
            { lock: moved, packages: packages('3.5.7-1~deb13u3') }
        )
        assert.deepEqual(
            Object.fromEntries(advisories.map((a) => [a.id, verdict(a)])),
            {
                'CVE-2026-1001': 'urgent',
                'CVE-2026-1003': 'judge',
                'CVE-2026-2001': 'judge',
                'CVE-2026-2006': 'urgent',
                'CVE-2026-3001': 'rated',
                'CVE-2026-4001': 'judge',
            }
        )
        const heap = advisories.find((a) => a.id === 'CVE-2026-2001')
        assert.deepEqual(heap.ratings, [{ by: 'openssl', text: 'Low' }])
        assert.equal(heap.others[0].by, 'CISA')
        assert.equal(kernel.notCompiled, 1)
        assert.match(changelogs[0].text, /4001/)
        assert.doesNotMatch(changelogs[0].text, /4000/)
    })

    it('needs both a network and no account to call a flaw reachable', () => {
        const ways = {
            'AV:N/AC:L/PR:N': true,
            'AV:A/AC:L/PR:N': true,
            'AV:L/AC:L/PR:N': false,
            'AV:N/AC:L/PR:L': false,
        }
        for (const [vector, expected] of Object.entries(ways)) {
            assert.equal(
                reachable({ vector: `CVSS:3.1/${vector}/UI:N` }),
                expected,
                vector
            )
        }
        assert.equal(reachable({}), false)
    })

    it('reads the version lists of GitHub advisories', () => {
        const advisory = (vulnerable_version_range, patched_versions) => ({
            vulnerabilities: [{ vulnerable_version_range, patched_versions }],
        })
        const containerd = advisory(
            '>= 2.0.13, < 2.0.15, >= 2.3.6, < 2.3.9, >= 2.4.0, < 2.4.4',
            '2.4.4, 2.3.9, 2.0.15'
        )
        assert.equal(fixes(containerd, '2.4.3', '2.4.4'), true)
        assert.equal(fixes(containerd, '2.4.2', '2.4.3'), false)
        assert.equal(fixes(containerd, '2.3.9', '2.4.4'), false)
        assert.equal(fixes(containerd, '2.3.8', '2.4.4'), true)
        assert.equal(
            fixes(
                advisory('>= 1.6.0-rc.1, <= 1.6.0', '1.6.1'),
                '1.5.0',
                '1.6.1'
            ),
            false
        )
        assert.equal(
            fixes(advisory('< 29.10.1', ''), '29.9.0', '29.10.2'),
            false
        )
    })

    it('reads the ranges of kernel CVE records', () => {
        const entry = { defaultStatus: 'affected', versions: FIXED_IN_6_18_63 }
        for (const [version, expected] of Object.entries({
            '5.10.1': false,
            '6.18.60': true,
            '6.18.63': false,
            '6.18.65': false,
            '6.19.1': true,
            '7.3.1': false,
        }))
            assert.equal(kernelAffected(entry, version), expected, version)
    })

    it('keeps every kernel CVE when the files it was built from are unknown', () => {
        const { found } = kernelAdvisories(
            RECORDS,
            undefined,
            '6.18.60',
            '6.18.65'
        )
        assert.equal(found.length, 3)
    })

    it('reads only the security part of the release notes in between', () => {
        const notes =
            upstream[
                'https://raw.githubusercontent.com/docker/docs/main/content/manuals/engine/release-notes/29.md'
            ]
        const found = releaseNoteAdvisories(notes, '29.9.3', '29.10.2')
        assert.deepEqual(
            found.map((a) => [a.id, a.url]),
            [
                [
                    'CVE-2026-3001',
                    'https://github.com/moby/sys/security/advisories/GHSA-aaaa-bbbb-cccc',
                ],
            ]
        )
    })
})

const HOSTILE =
    '`@octocat` <img src=x onerror=alert(1)> [x](https://evil.example)\n\nCloses NEM-1 | $(id) {{ secrets.X }}'
const nothing = { advisories: [], changelogs: [], kernel: {} }
const state = (version, moved = lock, extra) => ({
    lock: moved,
    packages: packages(version, extra),
})

function hostileAdvisory(i) {
    return {
        id: `CVE-2026-${5000 + i}`,
        url: `https://www.cve.org/CVERecord?id=CVE-2026-${5000 + i}`,
        packages: [HOSTILE],
        title: HOSTILE,
        ratings: [{ by: HOSTILE, text: HOSTILE, vector: NETWORK }],
        others: [],
        exploited: [],
    }
}

describe('the description', () => {
    it('says what changed, and that a snapshot alone is no change', () => {
        const before = state('3.5.7-1', lock, [stanza('gone', '1')])
        const after = state('3.5.8-1', lock, [stanza('new', '2')])
        const { changed, title, body } = describeRefresh({
            before,
            after,
            held: [{ name: 'docker-ce', version: '29', latest: '30' }],
            fixed: nothing,
        })
        assert.equal(changed, true)
        assert.match(title, /^chore\(os\): /)
        assert.match(body, /^\*\*No security fixes\.\*\*\n/)
        assert.match(
            body,
            /\| `libssl3t64` \| changed \| `3\.5\.7-1` \| `3\.5\.8-1` \|/
        )
        assert.match(body, /\| `gone` \| removed \| `1` \| {2}\|/)
        assert.match(body, /\| `new` \| added \| {2}\| `2` \|/)
        assert.match(body, /`docker-ce` `30`, now `29`/)
        assert.match(body, /^No ticket: \S/m)

        const later = { ...lock, debianSnapshot: '20261229T000000Z' }
        const same = describeRefresh({
            before: state('3.5.7-1'),
            after: state('3.5.7-1', later),
            held: [],
            fixed: nothing,
        })
        assert.equal(same.changed, false)
    })

    it('keeps upstream text inert, and fits GitHub with the rest in the full list', () => {
        const fixed = {
            ...nothing,
            advisories: Array.from({ length: 500 }, (_, i) =>
                hostileAdvisory(i)
            ),
            changelogs: [{ name: 'x', text: `${HOSTILE}\n\`\`\`\n@octocat` }],
        }
        const { title, urgent, body, advisories } = describeRefresh({
            before: state('1'),
            after: state('2'),
            held: [],
            fixed,
        })
        assert.equal(urgent, true)
        assert.match(title, /URGENT/)
        assert.match(
            body,
            /^\*\*Contains security fixes\.\*\*\n\n\*\*URGENT\.\*\*/
        )
        assert.ok(body.length < 65_536, String(body.length))
        assert.match(body, /\d+ more don't fit here/)
        assert.equal(advisories.match(/^- \[CVE-/gm).length, 500)

        const outsideCode = body
            .replace(/```text\n[\s\S]*?\n```/g, '')
            .replace(/`[^`\n]*`/g, '')
        assert.doesNotMatch(outsideCode, /octocat|evil|<img|secrets|\$\(id\)/)
        assert.doesNotMatch(body, /NEM-\d/)
    })

    it('quotes nothing as a dash', () => {
        assert.equal(quote(undefined), '`-`')
        assert.equal(quote('a\u202e`b`\n@c'), "`a 'b' @c`")
    })
})

describe('os/lock.json', () => {
    it('is formatted the way the refresh writes it', () => {
        const file = readFileSync(
            join(import.meta.dirname, '../../os/lock.json'),
            'utf8'
        )
        assert.equal(`${JSON.stringify(JSON.parse(file), null, 4)}\n`, file)
    })
})
