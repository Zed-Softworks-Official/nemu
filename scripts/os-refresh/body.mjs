import { reachable, verdict } from './advisories.mjs'

const BODY_LIMIT = 60_000
const CHANGELOG_LIMIT = 6_000

const withoutTickets = (text) => text.replace(/\bNEM-(?=\d)/gi, 'NEM ')

export function quote(text, limit = 200) {
    const plain = withoutTickets(String(text ?? ''))
        .replace(/[\p{C}\p{Z}\s]+/gu, ' ')
        .replaceAll('`', "'")
        .replaceAll('|', '¦')
        .trim()
    const cut = plain.length > limit ? `${plain.slice(0, limit)}…` : plain
    return `\`${cut || '-'}\``
}

function fence(text, limit) {
    const plain = withoutTickets(text)
        .replace(/[^\P{C}\n]/gu, '')
        .replaceAll('`', "'")
    const cut =
        plain.length > limit ? `${plain.slice(0, limit)}\n… cut here` : plain
    return `\`\`\`text\n${cut}\n\`\`\``
}

export function packageChanges(before, after) {
    const list = ({ lock, packages }) =>
        new Map([
            ...packages.map((p) => [p.Package, p.Version]),
            ['rugix-bakery (builds the image)', lock.bakery.split(/[:@]/)[1]],
        ])
    const old = list(before)
    const now = list(after)
    return [...new Set([...old.keys(), ...now.keys()])]
        .filter((name) => old.get(name) !== now.get(name))
        .sort()
        .map((name) => ({ name, from: old.get(name), to: now.get(name) }))
}

function packageTable(changes) {
    const kind = ({ from, to }) =>
        from === undefined ? 'added' : to === undefined ? 'removed' : 'changed'
    const cell = (version) => (version === undefined ? '' : quote(version))
    return [
        '| Package | | Old | New |',
        '|---|---|---|---|',
        ...changes.map(
            (c) =>
                `| ${quote(c.name)} | ${kind(c)} | ${cell(c.from)} | ${cell(c.to)} |`
        ),
    ].join('\n')
}

function rating({ by, text, vector }) {
    return `${quote(by, 60)} says ${quote(text, 60)}${vector ? ` ${quote(vector, 140)}` : ''}`
}

function advisoryLine(found) {
    const why = [
        ...found.exploited.map((by) => `**exploited**, says ${quote(by, 80)}`),
        ...(found.ratings.some(reachable)
            ? ['**reachable over a network without signing in**']
            : []),
    ]
    const says = [...found.ratings, ...found.others].map(rating)
    return `- [${found.id}](${found.url}) ${quote(found.packages.join(', '), 90)} ${quote(found.title, 140)}: ${[...why, ...says].join('; ') || 'no rating'}`
}

const GROUPS = [
    [
        'urgent',
        'Urgent',
        'Listed by CISA as exploited, or rated by the publisher of the advisory as reachable over a network (`AV:N`) or from next to it (`AV:A`) without signing in (`PR:N`).',
    ],
    [
        'judge',
        'For a person to judge',
        "The publisher of the advisory doesn't say how these are reached. Ratings by CISA are shown and mark nothing.",
    ],
    [
        'rated',
        'Rated, and not urgent',
        'The publisher of the advisory says these need local access or an account.',
    ],
]

function advisoryGroups(advisories) {
    const isKernel = (a) => a.packages[0].startsWith('Linux, ')
    return GROUPS.map(([key, title, about]) => ({
        title,
        about,
        lines: advisories
            .filter((a) => verdict(a) === key)
            .sort(
                (a, b) =>
                    Math.sign(b.exploited.length) -
                        Math.sign(a.exploited.length) ||
                    isKernel(a) - isKernel(b)
            )
            .map(advisoryLine),
    })).filter(({ lines }) => lines.length > 0)
}

const SOURCES = `| Source | What it can't tell |
|---|---|
| [Debian's security tracker](https://security-tracker.debian.org/tracker/), for packages from Debian | Whether a flaw is exploited or how it is reached. Its urgency is often "not yet assigned" |
| The CVE record of each of those, from [cve.org](https://www.cve.org) | How a flaw is reached, if its publisher gave no rating. The publisher is often not the project, but Red Hat or VulnCheck |
| [The kernel project's CVE records](https://git.kernel.org/pub/scm/linux/security/vulns.git), matched by the version Raspberry Pi built from | What Raspberry Pi's own patches fix or break, and whether a Controller uses the code. Many have no rating |
| The changelogs in Raspberry Pi's firmware packages | They seldom name a CVE. Raspberry Pi's [advisories](https://www.raspberrypi.com/security/) refuse scripts: **read them by hand**. Flaws in the bootloader EEPROM aren't fixed by any OS release |
| Docker: the published advisories of Engine, CLI, Compose, containerd and runc, and the [Engine's release notes](https://docs.docker.com/engine/release-notes/) | Fixes in Go and in libraries that no advisory names. The version of runc is the one containerd's source names |
| [Rugix's published advisories](https://github.com/rugix/rugix/security/advisories) | Fixes that got no advisory |
| [CISA's catalogue of exploited flaws](https://www.cisa.gov/known-exploited-vulnerabilities-catalog) | Exploitation that CISA hasn't confirmed |`

export function describe({ before, after, held, fixed, runUrl }) {
    const { advisories, changelogs, kernel } = fixed
    const changes = packageChanges(before, after)
    const urgent = advisories.filter((a) => verdict(a) === 'urgent').length
    const exploited = advisories.filter((a) => a.exploited.length > 0).length
    const security = advisories.length > 0
    const groups = advisoryGroups(advisories)
    const [from, to] = [before, after].map((s) => s.lock.debianSnapshot)
    const fullList = runUrl ? `[this run](${runUrl})` : 'the run'

    const head = [
        security ? '**Contains security fixes.**' : '**No security fixes.**',
        urgent > 0 &&
            `**URGENT.** Fixed advisories: ${advisories.length}. Flagged as exploited: ${exploited}. Flagged as reachable over a network without signing in: ${urgent - exploited} more. The target for these is Stable within 7 days of the upstream fix.`,
        `Moves \`os/lock.json\` from the Debian snapshot \`${from}\` to \`${to}\`, and the other pins to their newest versions. What to do with it: [Security fixes for Nemu OS](https://github.com/Zed-Softworks-Official/nemu/blob/canary/docs/deployment/os-security-fixes.md). Nothing here has run on a Raspberry Pi 5.`,
        held.length > 0 &&
            `**Held back.** A new major version waits for a person: ${held.map((h) => `${quote(h.name)} ${quote(h.latest)}, now ${quote(h.version)}`).join('; ')}.`,
        `## Packages\n\nIn the \`pi5\` image, which is what a Controller runs.\n\n${packageTable(changes)}`,
    ].filter(Boolean)
    const tail = [
        kernel.notCompiled > 0 &&
            `${kernel.notCompiled} more kernel CVEs are fixed in files that Raspberry Pi doesn't build into this kernel. They are left out.`,
        kernel.from !== kernel.to &&
            !kernel.filtered &&
            "This kernel package doesn't list the files it was built from, so every kernel CVE is here.",
        ...changelogs.map(
            ({ name, text }) =>
                `<details><summary>Raspberry Pi's changelog of ${quote(name).replaceAll('`', '').replace(/[<>&]/g, '')}</summary>\n\n${fence(text, CHANGELOG_LIMIT)}\n\n</details>`
        ),
        `## Sources\n\n${SOURCES}`,
        'No ticket: weekly refresh of the pinned inputs of Nemu OS',
    ].filter(Boolean)

    const section = ({ title, about, lines }, room) => {
        const kept = []
        let used = 0
        for (const line of lines) {
            used += line.length + 1
            if (used > room) break
            kept.push(line)
        }
        const left = lines.length - kept.length
        return [
            `### ${title} (${lines.length})\n\n${about}`,
            kept.length > 0 &&
                (title === 'Urgent'
                    ? kept.join('\n')
                    : `<details><summary>Show</summary>\n\n${kept.join('\n')}\n\n</details>`),
            left > 0 &&
                `${left} more don't fit here. They are in the summary of ${fullList} and in \`advisories.md\` of its artifact.`,
        ]
            .filter(Boolean)
            .join('\n\n')
    }

    const fixedLength = [...head, ...tail].join('\n\n').length
    const sections = ['## Security advisories fixed']
    if (!security) sections.push('None that the sources below name.')
    for (const group of groups) {
        const room =
            BODY_LIMIT - fixedLength - sections.join('\n\n').length - 600
        sections.push(section(group, Math.max(room, 0)))
    }
    const day = `${to.slice(0, 4)}-${to.slice(4, 6)}-${to.slice(6, 8)}`
    return {
        changed: changes.length > 0,
        security,
        urgent: urgent > 0,
        title: security
            ? `fix(os): ${urgent > 0 ? 'URGENT ' : ''}upstream security fixes up to ${day}`
            : `chore(os): upstream package updates up to ${day}`,
        body: `${[...head, ...sections, ...tail].join('\n\n')}\n`,
        advisories: `# Security advisories fixed\n\n${groups.map((g) => section(g, Infinity)).join('\n\n') || 'None.'}\n`,
    }
}
