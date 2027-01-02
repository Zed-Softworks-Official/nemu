import type { PlansRead } from '@nemu/controller/plan-hooks'
import {
    formatPlanDate,
    type HomePlan,
    type PlanOverview,
} from '@nemu/controller/plans'
import { fakeHomePlan, fakePlanOverview } from '@nemu/controller/testing'
import { PLAN_CATALOG } from '@nemu/protocol/plans'
import { fireEvent, render, screen } from '@testing-library/react-native'

import { PlanView } from '~/components/plan-view'

const DAY = 86_400_000
const soon = (days: number) => Date.now() + days * DAY - 1_000
const COMMUNITY = PLAN_CATALOG.community.name
const CLOUD = PLAN_CATALOG.supporter.name
const CLOUD_PLUS = PLAN_CATALOG.whale.name
const SELLING =
    /\$|€|£|price|a month|a year|subscribe|upgrade|buy|checkout|start trial/i

async function show(overview: PlanOverview, home: HomePlan) {
    const plans: PlansRead = {
        state: 'loaded',
        overview,
        home,
        reload: () => {},
    }
    await render(<PlanView home="Lake House" plans={plans} />)
}

const fact = (label: string, value: string) =>
    expect(
        screen.getAllByLabelText(`${label}: ${value}`).length
    ).toBeGreaterThan(0)
const noFact = (label: string) =>
    expect(screen.queryAllByLabelText(new RegExp(`^${label}: `))).toEqual([])

describe('The Plan screen', () => {
    afterEach(() => {
        expect(screen.queryAllByText(SELLING)).toEqual([])
        expect(screen.queryAllByRole('link')).toEqual([])
    })

    it('shows an Owner without a Plan what the Home has', async () => {
        await show(
            fakePlanOverview('community'),
            fakeHomePlan('community', null)
        )
        expect(screen.getAllByLabelText(`Plan: ${COMMUNITY}`)).toHaveLength(2)
        fact('Covered by', 'Not covered')
        fact('Trial', 'Not started')
        noFact('Cloud backup storage')
        expect(screen.queryAllByRole('button')).toEqual([])
    })

    it('counts a Trial’s days', async () => {
        const endsAt = soon(5)
        await show(
            fakePlanOverview('community'),
            fakeHomePlan('supporter', 'trial', {
                trial: { state: 'active', endsAt },
            })
        )
        fact('Covered by', 'Trial')
        fact('Trial', `5 days left · ends ${formatPlanDate(endsAt)}`)
        fact('Remote access', 'On')
        fact(
            'Cloud backups kept',
            `Newest ${PLAN_CATALOG.supporter.backupsPerHome}`
        )
    })

    it('says when a Trial ended', async () => {
        const endsAt = soon(-5)
        await show(
            fakePlanOverview('community'),
            fakeHomePlan('community', null, {
                trial: { state: 'used', endsAt },
            })
        )
        fact('Trial', `Ended ${formatPlanDate(endsAt)}`)
        fact('Covered by', 'Not covered')
    })

    it('shows what a paid Plan covers and uses', async () => {
        await show(
            fakePlanOverview('supporter', { names: ['Lake House', 'Cabin'] }),
            fakeHomePlan('supporter', 'plan')
        )
        expect(screen.getAllByLabelText(`Plan: ${CLOUD}`)).toHaveLength(2)
        fact('Covered by', 'Your Plan')
        fact('Covered Home', 'Lake House')
        fact('Not covered', 'Cabin')
        expect(
            screen.getAllByLabelText(/^Cloud backup storage: 240 MB of 1 GB$/)
        ).toHaveLength(2)
    })

    it('says a payment is past due', async () => {
        await show(
            fakePlanOverview('community', {
                subscription: { status: 'past_due' },
            }),
            fakeHomePlan('community', null, {
                trial: { state: 'used', endsAt: soon(-60) },
            })
        )
        fact('Payment', 'Past due')
    })

    it('says when a Plan renews', async () => {
        const periodEnd = soon(12)
        await show(
            fakePlanOverview('supporter', {
                subscription: { interval: 'annual', periodEnd },
            }),
            fakeHomePlan('supporter', 'plan')
        )
        fact('Billed', 'Yearly')
        fact('Renews', formatPlanDate(periodEnd))
    })

    it('says when a canceled Plan ends', async () => {
        const periodEnd = soon(12)
        await show(
            fakePlanOverview('supporter', {
                subscription: { periodEnd, ending: true },
            }),
            fakeHomePlan('supporter', 'plan')
        )
        fact('Ends', formatPlanDate(periodEnd))
        noFact('Renews')
    })

    it('says which Plan comes next, and when', async () => {
        const periodEnd = soon(12)
        await show(
            fakePlanOverview('whale', {
                subscription: {
                    periodEnd,
                    ending: true,
                    next: { plan: 'supporter', interval: 'month' },
                },
            }),
            fakeHomePlan('whale', 'plan')
        )
        fact('Changes', `${CLOUD} · Monthly from ${formatPlanDate(periodEnd)}`)
    })

    it('says another Owner’s Plan covers the Home', async () => {
        await show(
            fakePlanOverview('community'),
            fakeHomePlan('whale', 'plan', { paidByYou: false })
        )
        fact('Plan', CLOUD_PLUS)
        fact('Covered by', 'Another Owner’s Plan')
    })

    it('tells a Member who can change it, and nothing of their own', async () => {
        await show(
            fakePlanOverview('community', { names: [] }),
            fakeHomePlan('supporter', 'plan', {
                role: 'member',
                paidByYou: false,
                backup: null,
            })
        )
        fact('Covered by', 'An Owner’s Plan')
        expect(
            screen.getByText('An Owner of Lake House can change this.')
        ).toBeTruthy()
        expect(screen.queryByText('Your Plan')).toBeNull()
        noFact('Cloud backup storage')
    })

    it('waits for the internet, and reads again after a failure', async () => {
        const reload = jest.fn()
        await render(
            <PlanView home="Lake House" plans={{ state: 'loading', reload }} />
        )
        expect(
            screen.getByText('Your Plan appears here once Nemu is online.')
        ).toBeTruthy()

        await screen.rerender(
            <PlanView home="Lake House" plans={{ state: 'failed', reload }} />
        )
        expect(screen.getByText('Couldn’t load your Plan')).toBeTruthy()
        fireEvent.press(screen.getByRole('button', { name: 'Try again' }))
        expect(reload).toHaveBeenCalledTimes(1)
    })
})
