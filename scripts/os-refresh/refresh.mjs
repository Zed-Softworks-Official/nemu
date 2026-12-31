#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fixedAdvisories } from './advisories.mjs'
import { describe, packageChanges } from './body.mjs'
import { get } from './get.mjs'
import { newestLock } from './upstream.mjs'
import { parseControl } from './versions.mjs'

const root = resolve(import.meta.dirname, '../..')
const lockFile = join(root, 'os/lock.json')
const asFile = (lock) => `${JSON.stringify(lock, null, 4)}\n`

function buildPackageList() {
    return new Promise((done, fail) => {
        const build = spawn(join(root, 'os/build.sh'), ['pi5', '--packages'], {
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        let log = ''
        for (const stream of [build.stdout, build.stderr]) {
            stream.on('data', (chunk) => {
                log += chunk
                process.stderr.write(chunk)
            })
        }
        build.on('error', fail)
        build.on('close', (code) => {
            if (code === 0) return done()
            const reasons = log.match(/\b(error: |E: ).*/g) ?? []
            fail(
                new Error(
                    `the package list can't be built: ${[...new Set(reasons)].join(' ') || 'see the log'}`
                )
            )
        })
    })
}

async function packagesOf(lock) {
    const original = readFileSync(lockFile)
    writeFileSync(lockFile, asFile(lock))
    try {
        await buildPackageList()
    } finally {
        writeFileSync(lockFile, original)
    }
    return parseControl(
        readFileSync(join(root, 'os/out/pi5/dpkg-status'), 'utf8')
    )
}

const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { 'from-snapshot': { type: 'string' } },
})
const [out] = positionals
if (!out) {
    console.error(`usage: refresh.mjs OUT [--from-snapshot TIME]

Moves os/lock.json to the newest upstream versions and describes the change.
Writes lock.json, body.md, advisories.md and refresh.json to OUT, and leaves
os/lock.json as it was.

  --from-snapshot  compare with an older Debian snapshot, to try this out

GH_TOKEN, without any permission, raises GitHub's limit on requests.`)
    process.exit(2)
}
const snapshot = values['from-snapshot']
if (snapshot && !/^\d{8}T\d{6}Z$/.test(snapshot)) {
    console.error('--from-snapshot takes a time like 20261101T000000Z')
    process.exit(2)
}

try {
    const locked = JSON.parse(readFileSync(lockFile, 'utf8'))
    const old = snapshot ? { ...locked, debianSnapshot: snapshot } : locked
    const { lock, held } = await newestLock(get, old, new Date())
    const before = { lock: old, packages: await packagesOf(old) }
    const after = { lock, packages: await packagesOf(lock) }
    const { env } = process
    const runUrl =
        env.GITHUB_RUN_ID &&
        `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
    const nothing = { advisories: [], changelogs: [], kernel: {} }
    const fixed =
        packageChanges(before, after).length > 0
            ? await fixedAdvisories(get, before, after)
            : nothing
    const { body, advisories, ...summary } = describe({
        before,
        after,
        held,
        fixed,
        runUrl,
    })
    const base = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
    }).trim()
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'lock.json'), asFile(lock))
    writeFileSync(join(out, 'body.md'), body)
    writeFileSync(join(out, 'advisories.md'), advisories)
    writeFileSync(
        join(out, 'refresh.json'),
        `${JSON.stringify({ ...summary, held, base }, null, 4)}\n`
    )
    console.log(
        summary.changed
            ? `${summary.title}: see ${join(out, 'body.md')}`
            : 'No package changed, so there is nothing to refresh.'
    )
} catch (error) {
    console.error(
        `::error title=Nemu OS refresh::${error.message.replace(/\s+/g, ' ')}`
    )
    process.exit(1)
}
