// The Home backup clear-header vectors (ADR-0049) that
// `platform/backup-format` reads too, so the TypeScript and Rust readers of
// a backup's header cannot drift apart (S11).

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { readBackupHeader } from './home-backups.ts'

type Vector = {
    name: string
    file: string
    header?: {
        controllerId: string
        keyGeneration: number
        publicKey: string
        platformVersion: string
        createdAt: number
    }
}

const vectors = JSON.parse(
    readFileSync(
        new URL(
            '../../protocol/testdata/home-backup/header-vectors.json',
            import.meta.url
        ),
        'utf8'
    )
) as { valid: Vector[]; invalid: Vector[] }

const bytes = (base64: string) => new Uint8Array(Buffer.from(base64, 'base64'))
const base64 = (key: Uint8Array) => Buffer.from(key).toString('base64')

describe('Home backup header vectors shared with platform/backup-format', () => {
    for (const vector of vectors.valid) {
        it(`reads ${vector.name}`, () => {
            const header = readBackupHeader(bytes(vector.file))
            assert.ok(header, vector.name)
            assert.deepEqual(
                { ...header, publicKey: base64(header.publicKey) },
                vector.header
            )
        })
    }
    for (const vector of vectors.invalid) {
        it(`refuses ${vector.name}`, () => {
            assert.equal(readBackupHeader(bytes(vector.file)), null)
        })
    }
})
