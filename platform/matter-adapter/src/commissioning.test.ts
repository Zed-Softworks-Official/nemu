import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { classifyCommissionError } from './commissioning.ts'

describe('classifyCommissionError', () => {
    it('places the Rust adapter errors', () => {
        assert.equal(
            classifyCommissionError('device attestation failed: PaaNotTrusted')
                ?.kind,
            'attestation'
        )
        assert.equal(
            classifyCommissionError('wifi association failed')?.kind,
            'network_rejected'
        )
        assert.equal(
            classifyCommissionError('CASE session establishment failed')?.kind,
            'operational_session'
        )
        assert.equal(
            classifyCommissionError('operation timed out')?.kind,
            'timeout'
        )
    })

    it('gives the step and the reason from one rule', () => {
        assert.deepEqual(classifyCommissionError('BTP handshake failed'), {
            kind: 'pase_session',
            step: 'connecting',
            reason: 'unreachable',
        })
        assert.equal(
            classifyCommissionError('CASE session establishment failed')?.step,
            'joining_network'
        )
    })

    it('places attestation first, since it never falls back', () => {
        assert.equal(
            classifyCommissionError('attestation timed out on wifi')?.kind,
            'attestation'
        )
    })

    it('places nothing it has no rule for', () => {
        assert.equal(classifyCommissionError('something odd'), undefined)
    })
})
