#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import {
    existsSync,
    lstatSync,
    readdirSync,
    readFileSync,
    readlinkSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_OWNED_SKILLS = [
    'architect',
    'blast-radius',
    'full-send',
    'full-stop',
    'graphify',
    'opus-loop',
]

export const ROOT_AGENTS_MAX_BYTES = 4096
export const NESTED_AGENTS_MAX_BYTES = 2048
export const CODING_STANDARDS_MAX_BYTES = 1024

const TRIAL_GATE = 'platform/updater/src/os_trial.rs'
const TRIAL_GUARD =
    'os/recipes/nemu/files/usr/lib/systemd/system/nemu-trial-guard.service'
const TRIAL_GUARD_MARGIN_SECS = 120
const SKILL_ROOTS = ['.', 'packages/cloud']
const FOREIGN_LOCKFILES = /(^|\/)(package-lock\.json|yarn\.lock|bun\.lockb?)$/
const PUBLISHER_LOCKFILE = 'scripts/channel-publisher/package-lock.json'

function dirs(path) {
    if (!existsSync(path)) return []
    return readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
        .map((entry) => entry.name)
        .sort()
}

function treeEquals(a, b) {
    const sa = lstatSync(a)
    const sb = lstatSync(b)
    if (sa.isDirectory() !== sb.isDirectory()) return false
    if (!sa.isDirectory()) return readFileSync(a).equals(readFileSync(b))
    const na = readdirSync(a).sort()
    const nb = readdirSync(b).sort()
    if (na.join('\0') !== nb.join('\0')) return false
    return na.every((name) => treeEquals(join(a, name), join(b, name)))
}

export function checkSkillMirrors(root) {
    const errors = []
    for (const base of SKILL_ROOTS) {
        const source = join(root, base, '.agents/skills')
        const mirror = join(root, base, '.claude/skills')
        if (!existsSync(source)) continue
        const want = dirs(source)
        const have = dirs(mirror)
        for (const name of want.filter((n) => !have.includes(n))) {
            errors.push(
                `${join(base, '.claude/skills', name)} is missing: run \`ln -s ../../.agents/skills/${name} ${join(base, '.claude/skills', name)}\``
            )
        }
        for (const name of have.filter((n) => !want.includes(n))) {
            errors.push(
                `${join(base, '.claude/skills', name)} has no source in ${join(base, '.agents/skills')}: delete it`
            )
        }
        for (const name of want.filter((n) => have.includes(n))) {
            const link = join(mirror, name)
            const target = join(source, name)
            const ok = lstatSync(link).isSymbolicLink()
                ? resolve(mirror, readlinkSync(link)) === resolve(target)
                : treeEquals(link, target)
            if (!ok) {
                errors.push(
                    `${relative(root, link)} drifted from ${relative(root, target)}: make it a symlink to it`
                )
            }
        }
    }
    return errors
}

export function checkSkillLock(root) {
    const errors = []
    for (const base of SKILL_ROOTS) {
        const lockPath = join(root, base, 'skills-lock.json')
        if (!existsSync(lockPath)) continue
        const locked = Object.keys(
            JSON.parse(readFileSync(lockPath, 'utf8')).skills ?? {}
        )
        const present = dirs(join(root, base, '.agents/skills'))
        const owned = base === '.' ? REPO_OWNED_SKILLS : []
        for (const name of present) {
            if (!locked.includes(name) && !owned.includes(name)) {
                errors.push(
                    `${join(base, '.agents/skills', name)} is neither pinned in ${join(base, 'skills-lock.json')} nor listed in REPO_OWNED_SKILLS (scripts/agent-guardrails.mjs)`
                )
            }
        }
        for (const name of locked.filter((n) => !present.includes(n))) {
            errors.push(
                `${join(base, 'skills-lock.json')} pins ${name}, which is not installed: run \`npx skills experimental_install -a claude-code\` or drop the entry`
            )
        }
        for (const name of owned.filter((n) => !present.includes(n))) {
            errors.push(
                `REPO_OWNED_SKILLS lists ${name}, which is not in .agents/skills`
            )
        }
    }
    return errors
}

export function checkInstructionFiles(root, tracked) {
    const errors = []
    for (const file of tracked.filter((f) => /(^|\/)CLAUDE\.md$/.test(f))) {
        const text = readFileSync(join(root, file), 'utf8').trim()
        const agents = join(dirname(file), 'AGENTS.md')
        if (text !== '@AGENTS.md' || !tracked.includes(agents)) {
            errors.push(
                `${file} must contain only \`@AGENTS.md\`, with ${agents} beside it, so the two never drift`
            )
        }
    }
    if (tracked.includes('CODING_STANDARDS.md')) {
        const bytes = readFileSync(join(root, 'CODING_STANDARDS.md')).length
        if (bytes > CODING_STANDARDS_MAX_BYTES) {
            errors.push(
                `CODING_STANDARDS.md is ${bytes} bytes, over its ${CODING_STANDARDS_MAX_BYTES}-byte budget: keep only judgment calls; move checkable rules into a lint or test`
            )
        }
    }
    for (const file of tracked.filter((f) => /(^|\/)AGENTS\.md$/.test(f))) {
        const claude = join(dirname(file), 'CLAUDE.md')
        if (!tracked.includes(claude)) {
            errors.push(
                `${file} has no ${claude} (\`@AGENTS.md\`) beside it, so Claude never loads it`
            )
        }
        const bytes = readFileSync(join(root, file)).length
        const max =
            file === 'AGENTS.md'
                ? ROOT_AGENTS_MAX_BYTES
                : NESTED_AGENTS_MAX_BYTES
        if (bytes > max) {
            errors.push(
                `${file} is ${bytes} bytes, over its ${max}-byte budget: turn a rule into a check in scripts/agent-guardrails.mjs, a lint or a test instead of adding prose`
            )
        }
    }
    return errors
}

const LINK = /\[[^\]]*\]\(([^)\s]+)\)/g

export function agentFacingDocs(tracked) {
    return tracked.filter(
        (f) =>
            f.endsWith('.md') &&
            (/(^|\/)(AGENTS|CLAUDE)\.md$/.test(f) ||
                f === 'CODING_STANDARDS.md' ||
                f === 'DESIGN.md' ||
                f.startsWith('docs/agents/') ||
                REPO_OWNED_SKILLS.some((s) =>
                    f.startsWith(`.agents/skills/${s}/`)
                ))
    )
}

export function checkDocLinks(root, tracked) {
    const errors = []
    for (const file of agentFacingDocs(tracked)) {
        const text = readFileSync(join(root, file), 'utf8')
        for (const [, raw] of text.matchAll(LINK)) {
            if (/^[a-z]+:/i.test(raw) || raw.startsWith('#')) continue
            const target = resolve(root, dirname(file), raw.split('#')[0])
            if (!existsSync(target)) {
                errors.push(`${file} links to ${raw}, which does not exist`)
            }
        }
    }
    return errors
}

export function checkMobileLayout(tracked) {
    const errors = []
    for (const file of tracked) {
        if (FOREIGN_LOCKFILES.test(file) && file !== PUBLISHER_LOCKFILE) {
            errors.push(
                `${file}: this repo installs with pnpm only; delete it and run \`pnpm install\``
            )
        }
        if (/^apps\/mobile\/(ios|android)\//.test(file)) {
            errors.push(
                `${file}: ios/ and android/ are generated by Expo prebuild; configure native behaviour in app.json or a config plugin`
            )
        }
        if (
            file.startsWith('apps/mobile/src/app/') &&
            (!file.endsWith('.tsx') || /\.test\.tsx$/.test(file))
        ) {
            errors.push(
                `${file}: every file under apps/mobile/src/app is an Expo Router route; move non-route code to apps/mobile/src/components or src/lib`
            )
        }
    }
    return errors
}

const DASHBOARD_LAYOUT = 'apps/dashboard/src/app/(app)/layout.tsx'

export function checkDashboardWidths(root, tracked) {
    const errors = []
    for (const file of tracked) {
        if (
            !/^apps\/dashboard\/src\/.*(?<!\.test)\.tsx$/.test(file) ||
            file === DASHBOARD_LAYOUT ||
            !existsSync(join(root, file))
        ) {
            continue
        }
        const width = readFileSync(join(root, file), 'utf8').match(
            /\bmax-w-[3-7]xl\b/
        )
        if (width) {
            errors.push(
                `${file} uses ${width[0]}: ${DASHBOARD_LAYOUT} owns page width; use Page from components/dashboard/page.tsx and cap the control inside instead`
            )
        }
    }
    return errors
}

const TOKENS = 'packages/ui/src/styles/tokens.css'
const MOBILE_CSS = 'apps/mobile/src/global.css'
const MOBILE_COLORS = 'apps/mobile/src/constants/colors.ts'

function cssVars(text, selector) {
    const start = text.indexOf(`${selector} {`)
    if (start === -1) return {}
    const block = text.slice(start, text.indexOf('}', start))
    return Object.fromEntries(
        [...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, k, v]) => [k, v])
    )
}

export function oklchToHex(value) {
    const [l, c, h] = value.match(/[\d.]+/g).map(Number)
    const a = c * Math.cos((h * Math.PI) / 180)
    const b = c * Math.sin((h * Math.PI) / 180)
    const long = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
    const medium = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
    const short = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
    const channels = [
        4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
        -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
        -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short,
    ].map((linear) => {
        const x = Math.min(1, Math.max(0, linear))
        const srgb = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055
        return Math.round(srgb * 255)
            .toString(16)
            .padStart(2, '0')
    })
    return `#${channels.join('')}`
}

export function checkDesignTokens(root, tracked) {
    if (!tracked.includes(TOKENS)) return []
    const errors = []
    const read = (file) => readFileSync(join(root, file), 'utf8')
    const dark = cssVars(read(TOKENS), '.dark')
    for (const file of tracked) {
        if (!/^(apps|packages)\/.*\.css$/.test(file) || file === TOKENS)
            continue
        if (file === MOBILE_CSS || !existsSync(join(root, file))) continue
        for (const [, name] of read(file).matchAll(/^\s*--([\w-]+):/gm)) {
            if (name in dark) {
                errors.push(
                    `${file} redefines --${name}: change it in ${TOKENS}, so every surface keeps one palette`
                )
            }
        }
    }
    if (tracked.includes(MOBILE_CSS)) {
        const mobile = cssVars(read(MOBILE_CSS), ':root')
        for (const [name, value] of Object.entries(dark)) {
            if (mobile[name] !== value) {
                errors.push(
                    `${MOBILE_CSS} sets --${name} to ${mobile[name]}, but .dark in ${TOKENS} says ${value}: copy the value from ${TOKENS}`
                )
            }
        }
    }
    if (tracked.includes(MOBILE_COLORS)) {
        for (const [, key, hex] of read(MOBILE_COLORS).matchAll(
            /(\w+): '(#[0-9a-f]+)'/gi
        )) {
            const name = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
            const want = dark[name] && oklchToHex(dark[name])
            if (hex !== want) {
                errors.push(
                    `${MOBILE_COLORS} sets ${key} to ${hex}, but --${name} in ${TOKENS} is ${want ?? 'not defined'}: use that value`
                )
            }
        }
    }
    return errors
}

export function checkTrialGuard(root) {
    const gate = join(root, TRIAL_GATE)
    const guard = join(root, TRIAL_GUARD)
    if (!existsSync(gate) && !existsSync(guard)) return []
    const seconds = (file, pattern) =>
        Number(
            existsSync(file) && readFileSync(file, 'utf8').match(pattern)?.[1]
        )
    const gateEnds = seconds(
        gate,
        /^pub\(crate\) const GATE_ENDS_BEFORE_TRIAL_GUARD_SECS: u64 = (\d+);$/m
    )
    const guardActs = seconds(guard, /^Environment=GUARD_S=(\d+)$/m)
    if (gateEnds && guardActs >= gateEnds + TRIAL_GUARD_MARGIN_SECS) return []
    return [
        `${TRIAL_GUARD} restarts a Trial start after GUARD_S=${guardActs} seconds, but the health gate in ${TRIAL_GATE} ends at GATE_ENDS_BEFORE_TRIAL_GUARD_SECS=${gateEnds}: keep the guard at least ${TRIAL_GUARD_MARGIN_SECS} seconds later, so the Updater can still stop the services`,
    ]
}

const WRONG_OS_NAME = /\b(?:Nemu(?:\s|&nbsp;)*|nemu(?:\s|&nbsp;)+)OS\b/g
const AVOID_LINES = /^_Avoid_:.*$/gm

export function checkOsName(root, tracked) {
    const errors = []
    for (const file of tracked) {
        const path = join(root, file)
        if (!existsSync(path) || !lstatSync(path).isFile()) continue
        const bytes = readFileSync(path)
        if (bytes.includes(0)) continue
        let text = bytes.toString('utf8')
        if (file === 'CONTEXT.md') text = text.replace(AVOID_LINES, '')
        for (const { index } of text.matchAll(WRONG_OS_NAME)) {
            const line = text.slice(0, index).split('\n').length
            errors.push(
                `${file}:${line} misspells the operating system's name: write "nemuOS"`
            )
        }
    }
    return errors
}

export function runAll(root) {
    const tracked = execFileSync(
        'git',
        ['ls-files', '--cached', '--others', '--exclude-standard'],
        {
            cwd: root,
            encoding: 'utf8',
        }
    )
        .split('\n')
        .filter(Boolean)
    return [
        ...checkSkillMirrors(root),
        ...checkSkillLock(root),
        ...checkInstructionFiles(root, tracked),
        ...checkDocLinks(root, tracked),
        ...checkMobileLayout(tracked),
        ...checkDashboardWidths(root, tracked),
        ...checkDesignTokens(root, tracked),
        ...checkTrialGuard(root),
        ...checkOsName(root, tracked),
    ]
}

const TICKET_LINE = /^(Closes|Refs) NEM-\d+\s*$/m
const NO_TICKET_LINE = /^No ticket: \S.*$/m
const PROMOTION_HEAD = /^(canary|promote\/.+)$/
const NO_TICKET_HEAD = /^(sync\/|dependabot\/)/

function tickets(text, verbs = 'Closes|Refs') {
    const line = new RegExp(`^(?:${verbs}) (NEM-\\d+)\\s*$`, 'gm')
    return new Set([...text.matchAll(line)].map(([, id]) => id))
}

export function checkPullRequest({ base, head, body, commits = [] }) {
    const errors = []
    const warnings = []
    if (base === 'master' && !PROMOTION_HEAD.test(head)) {
        errors.push(
            `${head} -> master: only canary or a promote/* branch merges into master. Retarget this PR to canary.`
        )
    }
    if (
        !NO_TICKET_HEAD.test(head) &&
        !TICKET_LINE.test(body ?? '') &&
        !NO_TICKET_LINE.test(body ?? '')
    ) {
        errors.push(
            'the description has no `Closes NEM-123` or `Refs NEM-123` line of its own: add one for each ticket this PR completes or touches, or a `No ticket: <reason>` line for a quick fix with no ticket.'
        )
    }
    if (base === 'master') {
        const closed = tickets(body ?? '', 'Closes')
        const carried = new Set(commits.flatMap((m) => [...tickets(m)]))
        for (const id of [...carried].filter((t) => !closed.has(t)).sort()) {
            warnings.push(
                `${id} is referenced by a promoted commit but not closed here: add \`Closes ${id}\` if its work is In Review.`
            )
        }
    }
    return { errors, warnings }
}

function pullRequestFromEvent(root) {
    const event = JSON.parse(
        readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')
    )
    const { base, head, body } = event.pull_request
    const commits =
        base.ref === 'master'
            ? execFileSync(
                  'git',
                  ['log', '--format=%B%x00', `${base.sha}..${head.sha}`],
                  { cwd: root, encoding: 'utf8' }
              ).split('\0')
            : []
    return { base: base.ref, head: head.ref, body, commits }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    if (process.argv.includes('--pr')) {
        const { errors, warnings } = checkPullRequest(
            pullRequestFromEvent(root)
        )
        for (const warning of warnings) console.log(`::warning::${warning}`)
        for (const error of errors) console.log(`::error::${error}`)
        process.exit(errors.length ? 1 : 0)
    }
    const errors = runAll(root)
    for (const error of errors) console.error(`agent-guardrails: ${error}`)
    process.exit(errors.length ? 1 : 0)
}
