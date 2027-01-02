import assert from 'node:assert/strict'
import { it } from 'node:test'
import { PLAN_CATALOG } from './plans.ts'

it('has yearly prices Clerk can charge, as whole cents a month', () => {
    for (const { annualCents, name } of Object.values(PLAN_CATALOG)) {
        assert.equal(annualCents % 12, 0, name)
    }
})
