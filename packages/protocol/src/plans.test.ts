import assert from 'node:assert/strict'
import { it } from 'node:test'
import { changesNow, type PlanChoice } from './plans.ts'

const choice = (
    plan: PlanChoice['plan'],
    interval: PlanChoice['interval']
) => ({
    plan,
    interval,
})

it('switches now to a higher Plan, or from monthly to yearly', () => {
    const cloud = choice('supporter', 'month')
    assert.ok(changesNow(cloud, choice('whale', 'month')))
    assert.ok(
        changesNow(choice('supporter', 'annual'), choice('whale', 'month'))
    )
    assert.ok(changesNow(cloud, choice('supporter', 'annual')))
})

it('waits for the paid period to end before any other switch', () => {
    const plus = choice('whale', 'month')
    assert.ok(!changesNow(plus, choice('supporter', 'annual')))
    assert.ok(!changesNow(choice('whale', 'annual'), plus))
    assert.ok(!changesNow(plus, plus))
})
