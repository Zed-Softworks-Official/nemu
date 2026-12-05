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

const SKILL_ROOTS = ['.', 'packages/cloud']
const FOREIGN_LOCKFILES = /(^|\/)(package-lock\.json|yarn\.lock|bun\.lockb?)$/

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
        if (FOREIGN_LOCKFILES.test(file)) {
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
    ]
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const errors = runAll(root)
    for (const error of errors) console.error(`agent-guardrails: ${error}`)
    process.exit(errors.length ? 1 : 0)
}
