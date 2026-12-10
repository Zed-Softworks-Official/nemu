import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { capabilityConstraintRevisionSchema } from './capability.ts'

const baseRevision = {
    revisionId: 'limits-2026-09-11',
    declaredAt: '2026-09-11T20:00:00.000Z',
    effectiveAt: '2026-09-11T20:00:00.000Z',
    scale: 3,
    bounds: {
        minimum: 0,
        maximum: 1_000_000,
    },
    resolution: 1,
    freshnessMs: 60_000,
    historyAdmission: {
        maximumObservations: 60,
        intervalMs: 60_000,
    },
}

describe('Capability constraint revision contract', () => {
    it('rejects invalid scales, bounds, resolution, and freshness', () => {
        const invalidRevisions = [
            { ...baseRevision, scale: -1 },
            { ...baseRevision, scale: 10 },
            {
                ...baseRevision,
                bounds: { minimum: 10, maximum: 10 },
            },
            { ...baseRevision, resolution: 0 },
            { ...baseRevision, resolution: 1_000_001 },
            { ...baseRevision, freshnessMs: 0 },
            {
                ...baseRevision,
                historyAdmission: {
                    maximumObservations: 0,
                    intervalMs: 60_000,
                },
            },
        ]

        for (const revision of invalidRevisions) {
            assert.equal(
                capabilityConstraintRevisionSchema.safeParse(revision).success,
                false
            )
        }
    })

    it('models absolute, relative, and combined accuracy', () => {
        const accuracies = [
            { kind: 'absolute', maximumError: 5 },
            { kind: 'relative', maximumErrorPpm: 10_000 },
            {
                kind: 'absoluteAndRelative',
                absoluteMaximumError: 5,
                relativeMaximumErrorPpm: 10_000,
            },
        ]

        for (const accuracy of accuracies) {
            assert.equal(
                capabilityConstraintRevisionSchema.safeParse({
                    ...baseRevision,
                    accuracy,
                }).success,
                true
            )
        }

        const invalidAccuracies = [
            { kind: 'absolute' },
            { kind: 'absolute', maximumError: -1 },
            { kind: 'relative', maximumErrorPpm: 1_000_001 },
        ]
        for (const accuracy of invalidAccuracies) {
            assert.equal(
                capabilityConstraintRevisionSchema.safeParse({
                    ...baseRevision,
                    accuracy,
                }).success,
                false
            )
        }
    })

    it('refuses a revision that takes effect before it was declared', () => {
        assert.equal(
            capabilityConstraintRevisionSchema.safeParse({
                ...baseRevision,
                declaredAt: '2026-10-02T00:00:00.000Z',
                effectiveAt: '2026-10-01T00:00:00.000Z',
            }).success,
            false
        )
    })
})
