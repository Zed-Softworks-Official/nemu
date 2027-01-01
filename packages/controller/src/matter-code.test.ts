import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { readMatterCode } from './matter-code.ts'

function problem(raw: string): string | null {
    const reading = readMatterCode(raw)
    assert.equal(reading.ok, false)
    return reading.ok ? null : reading.problem
}

describe('readMatterCode', () => {
    it('accepts an 11-digit manual pairing code with or without separators', () => {
        const accepted = { ok: true, code: '34970112332' }
        assert.deepEqual(readMatterCode('34970112332'), accepted)
        assert.deepEqual(readMatterCode(' 3497-011-2332 '), accepted)
    })

    it('rejects a manual code whose check digit is wrong', () => {
        assert.match(problem('34970112331') ?? '', /check/i)
    })

    it('rejects manual codes of the wrong length', () => {
        assert.ok(problem('3497011233'))
        assert.ok(problem('349701123321'))
    })

    it('accepts a Matter QR payload as scanned', () => {
        assert.deepEqual(readMatterCode('MT:Y.K9042C00KA0648G00'), {
            ok: true,
            code: 'MT:Y.K9042C00KA0648G00',
        })
    })

    it('rejects QR codes that are not Matter codes', () => {
        assert.match(problem('https://example.com/setup') ?? '', /Matter/)
        assert.ok(problem('MT:abc'))
    })

    it('treats an empty entry as no code yet', () => {
        assert.equal(problem('  '), null)
    })
})
