import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { PLAN_CATALOG } from '@nemu/protocol/plans'
import { ConvexError } from 'convex/values'
import {
    accountPlanFacts,
    canStartTrial,
    formatPlanDate,
    type HomePlan,
    homePlanFacts,
    type PlanFact,
    type PlanOverview,
    type PlanSubscription,
    planRefusal,
    showsAccountPlan,
    trialEndingNotice,
} from './plans.ts'

const DAY = 86_400_000
const NOW = Date.UTC(2027, 0, 10, 12)
const CLOUD = PLAN_CATALOG.supporter.name
const CLOUD_PLUS = PLAN_CATALOG.whale.name
const options = { trialsEnabled: true, now: NOW }

const community: PlanOverview = {
    plan: 'community',
    billingEnabled: true,
    trialsEnabled: true,
    homeLimit: 0,
    subscription: null,
    usedBytes: 0,
    allowedBytes: 0,
    homes: [
        { controllerId: 'lake', name: 'Lake', covered: false, chosen: false },
    ],
}

const uncovered: HomePlan = {
    role: 'owner',
    plan: 'community',
    source: null,
    paidByYou: false,
    relayAllowed: false,
    trial: { state: 'available', endsAt: null },
    backup: { retention: 0, usedBytes: 0, allowedBytes: 0 },
}

const onTrial: HomePlan = {
    ...uncovered,
    plan: 'supporter',
    source: 'trial',
    relayAllowed: true,
    trial: { state: 'active', endsAt: NOW + 12 * DAY },
    backup: { retention: 7, usedBytes: 1_000, allowedBytes: 2_000 },
}

const value = (facts: PlanFact[], label: string) =>
    facts.find((fact) => fact.label === label)?.value

describe('What a Home gets', () => {
    it('counts the days left in a Trial', () => {
        const facts = homePlanFacts(onTrial, options)
        assert.equal(value(facts, 'Plan'), CLOUD)
        assert.equal(value(facts, 'Covered by'), 'Trial')
        assert.equal(
            value(facts, 'Trial'),
            `12 days left · ends ${formatPlanDate(NOW + 12 * DAY)}`
        )
        assert.equal(value(facts, 'Cloud backups kept'), 'Newest 7')
        assert.equal(value(facts, 'Cloud backup storage'), '1 KB of 2 KB')
    })

    it('counts a started day as a day left, and never below one', () => {
        const ending = (endsAt: number) =>
            value(
                homePlanFacts(
                    { ...onTrial, trial: { state: 'active', endsAt } },
                    options
                ),
                'Trial'
            )
        assert.match(ending(NOW + 1) ?? '', /^1 day left/)
        assert.match(ending(NOW + DAY + 1) ?? '', /^2 days left/)
        assert.match(ending(NOW) ?? '', /^Ended /)
    })

    it('says what an uncovered Home is missing', () => {
        const facts = homePlanFacts(uncovered, options)
        assert.equal(value(facts, 'Covered by'), 'Not covered')
        assert.equal(value(facts, 'Remote access'), `Needs a ${CLOUD} Plan`)
        assert.equal(value(facts, 'Trial'), 'Not started')
        assert.equal(value(facts, 'Cloud backup storage'), undefined)
    })

    it('leaves the Trial out while nobody can start one', () => {
        const facts = homePlanFacts(uncovered, {
            ...options,
            trialsEnabled: false,
        })
        assert.equal(value(facts, 'Trial'), undefined)
    })

    it('tells Owners and Members apart when someone else pays', () => {
        const paid: HomePlan = { ...onTrial, source: 'plan' }
        assert.equal(
            value(homePlanFacts(paid, options), 'Covered by'),
            'Another Owner’s Plan'
        )
        const member: HomePlan = { ...paid, role: 'member', backup: null }
        const facts = homePlanFacts(member, options)
        assert.equal(value(facts, 'Covered by'), 'An Owner’s Plan')
        assert.equal(value(facts, 'Cloud backup storage'), undefined)
        assert.equal(value(facts, 'Cloud backups kept'), undefined)
    })
})

describe('What an Account has', () => {
    const monthly: PlanSubscription = {
        interval: 'month',
        status: 'active',
        periodEnd: NOW,
        ending: false,
        next: null,
    }
    const paid: PlanOverview = {
        ...community,
        plan: 'whale',
        homeLimit: 3,
        subscription: monthly,
        usedBytes: 0,
        allowedBytes: 2_000,
        homes: [
            { controllerId: 'a', name: 'Lake', covered: true, chosen: true },
            { controllerId: 'b', name: 'Town', covered: true, chosen: false },
            { controllerId: 'c', name: 'Barn', covered: false, chosen: false },
        ],
    }

    it('lists which Homes its Plan covers', () => {
        const facts = accountPlanFacts(paid)
        assert.equal(value(facts, 'Plan'), CLOUD_PLUS)
        assert.equal(value(facts, 'Covered Homes'), 'Lake, Town')
        assert.equal(value(facts, 'Not covered'), 'Barn')
    })

    it('says when the Plan renews, ends or changes, but only one of them', () => {
        const dates = (subscription: Partial<PlanSubscription>) =>
            accountPlanFacts({
                ...paid,
                subscription: { ...monthly, ...subscription },
            })
                .filter(({ label }) =>
                    ['Billed', 'Renews', 'Ends', 'Changes'].includes(label)
                )
                .map(({ label, value }) => `${label}: ${value}`)
        const date = formatPlanDate(NOW)
        const next = { plan: 'supporter', interval: 'month' } as const
        assert.deepEqual(dates({ interval: 'annual' }), [
            'Billed: Yearly',
            `Renews: ${date}`,
        ])
        assert.deepEqual(dates({ ending: true }), [
            'Billed: Monthly',
            `Ends: ${date}`,
        ])
        for (const ending of [true, false]) {
            assert.deepEqual(dates({ ending, next }), [
                'Billed: Monthly',
                `Changes: ${CLOUD} · Monthly from ${date}`,
            ])
        }
        assert.deepEqual(dates({ periodEnd: null }), [
            'Billed: Monthly',
            'Renews: Unknown',
        ])
    })

    it('leaves billing out of a Plan whose subscription it doesn’t know', () => {
        const facts = accountPlanFacts({ ...paid, subscription: null })
        assert.equal(value(facts, 'Plan'), CLOUD_PLUS)
        assert.equal(value(facts, 'Billed'), undefined)
        assert.equal(value(facts, 'Renews'), undefined)
        assert.equal(value(facts, 'Covered Homes'), 'Lake, Town')
    })

    it('says a payment is past due on a Plan that gives nothing now', () => {
        const facts = accountPlanFacts({
            ...community,
            subscription: { ...monthly, status: 'past_due' },
        })
        assert.deepEqual(facts, [
            { label: 'Plan', value: PLAN_CATALOG.community.name },
            { label: 'Payment', value: 'Past due' },
        ])
    })

    it('hides an empty Account from a Member, but never a Plan they pay for', () => {
        const none = { ...community, homes: [] }
        assert.equal(showsAccountPlan(none, 'member'), false)
        assert.equal(showsAccountPlan(none, 'owner'), true)
        assert.equal(
            showsAccountPlan({ ...none, plan: 'supporter' }, 'member'),
            true
        )
    })
})

describe('The Trial', () => {
    it('is offered only to an Owner of an uncovered Home that never had one', () => {
        assert.equal(canStartTrial(uncovered, community), true)
        assert.equal(
            canStartTrial({ ...uncovered, role: 'member' }, community),
            false
        )
        assert.equal(
            canStartTrial(uncovered, { ...community, trialsEnabled: false }),
            false
        )
        assert.equal(
            canStartTrial(
                { ...uncovered, trial: { state: 'used', endsAt: NOW } },
                community
            ),
            false
        )
        assert.equal(
            canStartTrial({ ...uncovered, source: 'plan' }, community),
            false
        )
    })

    it('warns Owners in its last week, unless a Plan already covers the Home', () => {
        const ending: HomePlan = {
            ...onTrial,
            trial: { state: 'active', endsAt: NOW + 3 * DAY },
        }
        assert.equal(
            trialEndingNotice(ending, NOW)?.title,
            'The Trial ends in 3 days'
        )
        assert.equal(trialEndingNotice(onTrial, NOW), null)
        assert.equal(
            trialEndingNotice({ ...ending, source: 'plan' }, NOW),
            null
        )
        assert.equal(
            trialEndingNotice({ ...ending, role: 'member' }, NOW),
            null
        )
        assert.equal(trialEndingNotice(ending, NOW + 3 * DAY), null)
    })

    it('explains every refusal a payment can meet', () => {
        const codes = [
            'billing_off',
            'billing_unavailable',
            'billing_email_unverified',
            'billing_email_taken',
            'billing_email_unusable',
            'already_subscribed',
            'no_subscription',
            'plan_ending',
            'payment_due',
            'payment_failed',
        ]
        const sentences = codes.map((code) =>
            planRefusal(new ConvexError({ code }))
        )
        assert.equal(new Set(sentences).size, codes.length)
        assert.ok(!sentences.includes(planRefusal(new Error('offline'))))
    })

    it('explains a refusal, and says when the servers didn’t answer', () => {
        assert.equal(
            planRefusal(new ConvexError({ code: 'trial_used' })),
            'This Home has already had its Trial.'
        )
        assert.match(
            planRefusal(new Error('offline')),
            /didn’t answer\. Try again\.$/
        )
    })
})
