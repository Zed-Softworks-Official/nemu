import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { PLAN_CATALOG } from '@nemu/protocol/plans'
import { ConvexHttpClient } from 'convex/browser'
import { makeFunctionReference } from 'convex/server'

const ACCOUNTS = 12
const UPLOAD_BYTES = 4096

const state =
    process.env.NEMU_CONVEX_LOCAL_DIR ??
    join(
        process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state'),
        'nemu/convex-local'
    )
const env = parseEnv(readFileSync(join(state, 'env'), 'utf8'))
const client = new ConvexHttpClient(env.CONVEX_SELF_HOSTED_URL)
client.setAdminAuth(env.CONVEX_SELF_HOSTED_ADMIN_KEY)

const convex = (...args) =>
    execFileSync('node_modules/.bin/convex', args, {
        cwd: join(state, 'package'),
        env: { ...process.env, ...env },
        encoding: 'utf8',
        stdio: 'pipe',
    })
const run = (name, args) =>
    client.function(
        makeFunctionReference(`cloudBackups:${name}`),
        undefined,
        args
    )

async function upload(controllerId) {
    const { uploadUrl } = await run('uploadUrl', { controllerId })
    const response = await fetch(uploadUrl, {
        method: 'POST',
        body: crypto.getRandomValues(new Uint8Array(UPLOAD_BYTES)),
    })
    return (await response.json()).storageId
}

const scratch = mkdtempSync(join(tmpdir(), 'nemu-storage-cap-'))
function seed(table, rows) {
    const file = join(scratch, `${table}.jsonl`)
    writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n'))
    convex('import', '--table', table, '--replace', '--yes', file)
}

const storedFiles = () =>
    new Map(
        convex('data', '_storage', '--limit', '1000', '--format', 'jsonl')
            .split('\n')
            .filter((line) => line.startsWith('{'))
            .map((line) => JSON.parse(line))
            .map((file) => [file._id, file.sha256])
    )

const pairs = Array.from({ length: ACCOUNTS }, (_, n) => ({
    accountId: `user_${n}`,
    homes: [0, 1].map((home) => `nemu_${n}_${home}`),
}))
const homes = pairs.flatMap(({ accountId, homes }) =>
    homes.map((controllerId) => ({ accountId, controllerId }))
)

try {
    convex('env', 'set', 'PLANS_ENFORCE_STORAGE', 'true')
    seed(
        'controllers',
        homes.map(({ controllerId }) => ({
            controllerId,
            publicKey: `key-${controllerId}`,
            name: controllerId,
            registeredAt: 1,
        }))
    )
    seed(
        'membershipRoutes',
        homes.map(({ accountId, controllerId }) => ({
            controllerId,
            identityEpoch: 1,
            membershipId: `membership-${controllerId}`,
            accountId,
            state: 'active',
            role: 'owner',
            sequence: 1,
            accessClientIds: [],
            signature: 'signature',
        }))
    )
    seed(
        'accountPlans',
        pairs.map(({ accountId }) => ({
            accountId,
            plan: 'supporter',
            updatedAt: 1,
        }))
    )
    seed(
        'cloudBackupHomes',
        homes.map(({ controllerId }) => ({ controllerId, optedIn: true }))
    )
    const latest = await Promise.all(
        homes.map(({ controllerId }) => upload(controllerId))
    )
    const cap = PLAN_CATALOG.supporter.accountBytes
    seed(
        'cloudBackups',
        homes.map(({ controllerId }, index) => ({
            controllerId,
            createdAt: 1,
            bytes: cap / 2 - UPLOAD_BYTES / 2,
            platformVersion: '2026.12.0',
            keyGeneration: 1,
            storageId: latest[index],
        }))
    )

    const uploads = await Promise.all(
        homes.map(({ controllerId }) => upload(controllerId))
    )
    const files = storedFiles()
    const results = await Promise.all(
        homes.map(({ controllerId }, index) =>
            run('record', {
                controllerId,
                storageId: uploads[index],
                sha256: files.get(uploads[index]),
                createdAt: 2,
                bytes: UPLOAD_BYTES,
                platformVersion: '2026.12.0',
                keyGeneration: 1,
            })
        )
    )

    const left = storedFiles()
    for (const [pair, { accountId }] of pairs.entries()) {
        const both = [pair * 2, pair * 2 + 1]
        const refused = both.filter((index) => results[index].error)
        assert.equal(refused.length, 1, `${accountId}: one of two fits`)
        assert.equal(results[refused[0]].error, 'storage_limit')
        assert.ok(!left.has(uploads[refused[0]]), 'the refused file is deleted')
        for (const index of both) assert.ok(left.has(latest[index]))
    }
    assert.equal(left.size, files.size - ACCOUNTS)
    console.log(
        `${ACCOUNTS} Accounts at their cap: of each pair of simultaneous backups one was kept and one refused, and no file was left over.`
    )
} finally {
    convex('env', 'remove', 'PLANS_ENFORCE_STORAGE')
    rmSync(scratch, { recursive: true, force: true })
}
