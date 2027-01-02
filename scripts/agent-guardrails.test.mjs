import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import {
    checkDashboardWidths,
    checkDesignTokens,
    checkDocLinks,
    checkInstructionFiles,
    checkMobileLayout,
    checkOsName,
    checkPullRequest,
    checkSkillLock,
    checkSkillMirrors,
    checkTrialGuard,
    REPO_OWNED_SKILLS,
    ROOT_AGENTS_MAX_BYTES,
} from './agent-guardrails.mjs'

function repo(files) {
    const root = mkdtempSync(join(tmpdir(), 'guardrails-'))
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), content)
    }
    return root
}

function withSkills(names, lock = names) {
    const files = {
        'skills-lock.json': JSON.stringify({
            skills: Object.fromEntries(lock.map((n) => [n, {}])),
        }),
    }
    for (const n of [...names, ...REPO_OWNED_SKILLS]) {
        files[`.agents/skills/${n}/SKILL.md`] = n
    }
    return files
}

function linkAll(root, names) {
    mkdirSync(join(root, '.claude/skills'), { recursive: true })
    for (const n of names) {
        symlinkSync(
            `../../.agents/skills/${n}`,
            join(root, '.claude/skills', n)
        )
    }
}

describe('skill mirrors', () => {
    it('accept a symlink per skill', () => {
        const root = repo(withSkills(['tdd']))
        linkAll(root, ['tdd', ...REPO_OWNED_SKILLS])
        assert.deepEqual(checkSkillMirrors(root), [])
    })

    it('report a skill Claude cannot see', () => {
        const root = repo(withSkills(['tdd']))
        linkAll(root, REPO_OWNED_SKILLS)
        assert.match(
            checkSkillMirrors(root).join(),
            /\.claude\/skills\/tdd is missing/
        )
    })

    it('report a copied skill that drifted', () => {
        const root = repo({
            ...withSkills(['tdd']),
            '.claude/skills/tdd/SKILL.md': 'stale',
        })
        linkAll(root, REPO_OWNED_SKILLS)
        assert.match(checkSkillMirrors(root).join(), /drifted/)
    })
})

describe('skill lock', () => {
    it('report a skill that is neither pinned nor repo-owned', () => {
        const root = repo(withSkills(['tdd', 'stray'], ['tdd']))
        assert.match(checkSkillLock(root).join(), /stray is neither pinned/)
    })

    it('report a pinned skill that is not installed', () => {
        const root = repo(withSkills(['tdd'], ['tdd', 'gone']))
        assert.match(checkSkillLock(root).join(), /pins gone/)
    })
})

describe('instruction files', () => {
    it('accept an AGENTS.md with a CLAUDE.md that imports it', () => {
        const root = repo({
            'AGENTS.md': '# Nemu',
            'CLAUDE.md': '@AGENTS.md\n',
        })
        assert.deepEqual(
            checkInstructionFiles(root, ['AGENTS.md', 'CLAUDE.md']),
            []
        )
    })

    it('report an AGENTS.md Claude never loads', () => {
        const root = repo({ 'apps/x/AGENTS.md': 'x' })
        assert.match(
            checkInstructionFiles(root, ['apps/x/AGENTS.md']).join(),
            /never loads it/
        )
    })

    it('report a CLAUDE.md that duplicates its AGENTS.md', () => {
        const root = repo({ 'AGENTS.md': 'same', 'CLAUDE.md': 'same' })
        assert.match(
            checkInstructionFiles(root, ['AGENTS.md', 'CLAUDE.md']).join(),
            /must contain only/
        )
    })

    it('report a root AGENTS.md over its budget', () => {
        const root = repo({
            'AGENTS.md': 'x'.repeat(ROOT_AGENTS_MAX_BYTES + 1),
            'CLAUDE.md': '@AGENTS.md',
        })
        assert.match(
            checkInstructionFiles(root, ['AGENTS.md', 'CLAUDE.md']).join(),
            /over its 4096-byte budget/
        )
    })
})

describe('doc links', () => {
    it('report a relative link to a missing file and skip URLs', () => {
        const root = repo({
            'AGENTS.md': '[a](docs/missing.md) [b](https://x.test) [c](#top)',
        })
        assert.deepEqual(checkDocLinks(root, ['AGENTS.md']), [
            'AGENTS.md links to docs/missing.md, which does not exist',
        ])
    })
})

describe('mobile layout', () => {
    it('report foreign lockfiles, native folders and non-route files', () => {
        const errors = checkMobileLayout([
            'apps/mobile/package-lock.json',
            'scripts/channel-publisher/package-lock.json',
            'apps/mobile/ios/Podfile',
            'apps/mobile/src/app/use-thing.ts',
            'apps/mobile/src/app/home.test.tsx',
            'apps/mobile/src/app/(app)/_layout.tsx',
        ])
        assert.equal(errors.length, 4)
    })
})

describe('dashboard widths', () => {
    const layout = 'apps/dashboard/src/app/(app)/layout.tsx'

    it('report a page that caps its own width', () => {
        const page = 'apps/dashboard/src/app/(app)/rooms/page.tsx'
        const card = 'apps/dashboard/src/components/card.tsx'
        const root = repo({
            [page]: '<div className="mx-auto max-w-3xl" />',
            [card]: '<div className="sm:max-w-7xl" />',
        })
        const errors = checkDashboardWidths(root, [page, card])
        assert.equal(errors.length, 2)
        assert.match(errors[0], /rooms\/page\.tsx uses max-w-3xl/)
        assert.match(errors[1], /card\.tsx uses max-w-7xl/)
    })

    it('accept the app layout, capped controls, tests, other apps and deleted files', () => {
        const files = {
            [layout]: '<div className="max-w-7xl" />',
            'apps/dashboard/src/components/form.tsx':
                '<input className="max-w-md" /><p className="max-w-2xl" />',
            'apps/dashboard/src/components/form.test.tsx': 'max-w-5xl',
            'apps/web/src/app/page.tsx': '<div className="max-w-5xl" />',
        }
        assert.deepEqual(
            checkDashboardWidths(repo(files), [
                ...Object.keys(files),
                'apps/dashboard/src/components/deleted.tsx',
            ]),
            []
        )
    })
})

describe('trial guard', () => {
    const gate =
        'pub(crate) const GATE_ENDS_BEFORE_TRIAL_GUARD_SECS: u64 = 480;'
    const files = (gateLine, guardLine) => ({
        'platform/updater/src/os_trial.rs': `${gateLine}\n`,
        'os/recipes/nemu/files/usr/lib/systemd/system/nemu-trial-guard.service': `[Service]\n${guardLine}\n`,
    })

    it('accepts a guard that leaves the gate time to fall back', () => {
        const root = repo(files(gate, 'Environment=GUARD_S=600'))
        assert.deepEqual(checkTrialGuard(root), [])
    })

    it('reports a guard that is too early or a time it cannot read', () => {
        for (const [gateLine, guardLine] of [
            [gate, 'Environment=GUARD_S=599'],
            [gate, 'Environment=GUARD_SECONDS=600'],
            ['const GATE_ENDS: u64 = 480;', 'Environment=GUARD_S=600'],
        ]) {
            const errors = checkTrialGuard(repo(files(gateLine, guardLine)))
            assert.equal(errors.length, 1)
            assert.match(errors[0], /GUARD_S/)
        }
    })
})

describe('OS name', () => {
    const split = ['Nemu', 'OS'].join(' ')
    const capitalized = ['Nemu', 'OS'].join('')
    const check = (files) => checkOsName(repo(files), Object.keys(files))

    it('report each place that splits or capitalizes the name', () => {
        const errors = check({
            'docs/a.md': `# nemuOS\n\nInstall ${split}.\n`,
            'docs/b.md': split.replace(' ', '\n'),
            'apps/a.tsx': split.replace(' ', '\u00a0'),
            'CONTEXT.md': `_Avoid_: Firmware\n\n**${split}**:\n`,
            'docs/c.md': `Install ${capitalized}.`,
            'docs/d.md': split.replace('N', 'n'),
        })
        assert.equal(errors.length, 6)
        assert.match(errors[0], /docs\/a\.md:3 .*write "nemuOS"/)
        assert.match(errors[3], /CONTEXT\.md:3 /)
    })

    it('accept the name, identifiers, binaries, deleted files and the glossary line', () => {
        const files = {
            'docs/a.md': 'nemuOS runs nemu-os.service',
            'image.png': `\0${split}`,
            'CONTEXT.md': `**nemuOS**:\n_Avoid_: ${capitalized}, ${split}, Firmware\n`,
        }
        assert.deepEqual(
            checkOsName(repo(files), [...Object.keys(files), 'deleted.md']),
            []
        )
    })
})

describe('design tokens', () => {
    const TOKENS = 'packages/ui/src/styles/tokens.css'
    const MOBILE = 'apps/mobile/src/global.css'
    const COLORS = 'apps/mobile/src/constants/colors.ts'
    const dark = '--background: oklch(0.2 0.002 256.84);'
    const matching = {
        [TOKENS]: `:root { --background: oklch(1 0 0); }\n.dark { ${dark} }`,
        [MOBILE]: `:root { ${dark} }`,
        [COLORS]: "export const colors = { background: '#151617' }",
    }
    const check = (files) => checkDesignTokens(repo(files), Object.keys(files))

    it('accept one palette on every surface', () => {
        assert.deepEqual(check(matching), [])
    })

    it('report an app stylesheet that overrides a token', () => {
        const file = 'apps/dashboard/src/styles/globals.css'
        assert.match(
            check({ ...matching, [file]: `.dark {\n    ${dark}\n}` }).join(),
            /globals\.css redefines --background/
        )
    })

    it('report a mobile token that is missing or different', () => {
        assert.match(
            check({ ...matching, [MOBILE]: ':root { }' }).join(),
            /sets --background to undefined/
        )
    })

    it('report a mobile hex color that differs from its token', () => {
        assert.match(
            check({
                ...matching,
                [COLORS]: "export const colors = { background: '#171819' }",
            }).join(),
            /sets background to #171819.*#151617/
        )
    })
})

describe('pull requests', () => {
    const body = 'Fixes a thing.\n\nCloses NEM-12\n'

    it('accept a canary PR that closes its ticket', () => {
        assert.deepEqual(
            checkPullRequest({ base: 'canary', head: 'feature/nem-12', body }),
            { errors: [], warnings: [] }
        )
    })

    it('reject a feature branch into master', () => {
        const { errors } = checkPullRequest({
            base: 'master',
            head: 'feature/nem-12',
            body,
        })
        assert.match(errors.join(), /Retarget this PR to canary/)
    })

    it('accept a promote branch into master', () => {
        const { errors } = checkPullRequest({
            base: 'master',
            head: 'promote/0.1.9',
            body,
        })
        assert.deepEqual(errors, [])
    })

    it('reject a description with no ticket line', () => {
        const { errors } = checkPullRequest({
            base: 'canary',
            head: 'feature/x',
            body: 'Mentions NEM-12 inline only.',
        })
        assert.match(errors.join(), /no `Closes NEM-123`/)
    })

    it('let a quick fix through with a No ticket line', () => {
        const { errors } = checkPullRequest({
            base: 'canary',
            head: 'fix/typo',
            body: 'Fixes a typo.\n\nNo ticket: one-line copy fix\n',
        })
        assert.deepEqual(errors, [])
    })

    it('reject a No ticket line without a reason', () => {
        const { errors } = checkPullRequest({
            base: 'canary',
            head: 'fix/typo',
            body: 'No ticket:\n',
        })
        assert.match(errors.join(), /No ticket: <reason>/)
    })

    it('let a Hotfix sync PR through without a ticket', () => {
        const { errors } = checkPullRequest({
            base: 'canary',
            head: 'sync/stable-0.1.9-to-canary',
            body: '',
        })
        assert.deepEqual(errors, [])
    })

    it('warn about promoted tickets the promotion does not close', () => {
        const { warnings } = checkPullRequest({
            base: 'master',
            head: 'canary',
            body,
            commits: ['fix: a\n\nRefs NEM-12', 'feat: b\n\nRefs NEM-30'],
        })
        assert.equal(warnings.length, 1)
        assert.match(warnings[0], /NEM-30/)
    })
})

describe('coding standards', () => {
    it('report a standards file over its budget', () => {
        const root = repo({ 'CODING_STANDARDS.md': 'x'.repeat(2000) })
        assert.match(
            checkInstructionFiles(root, ['CODING_STANDARDS.md']).join(),
            /CODING_STANDARDS\.md is 2000 bytes/
        )
    })
})
