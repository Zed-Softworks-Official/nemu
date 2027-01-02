import {
    clearRememberedControllerId,
    setRememberedControllerId,
} from '@nemu/controller'
import {
    formatPlanDate,
    type HomePlan,
    type PlanOverview,
    planRefusal,
} from '@nemu/controller/plans'
import {
    FakeController,
    fakeHomePlan,
    fakePlanOverview,
} from '@nemu/controller/testing'
import { PLAN_CATALOG } from '@nemu/protocol/plans'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeClerk } from '~/test/fake-clerk'
import { FakePlansConvex, PlansHost } from '~/test/fake-plans'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { UnreachableNotice } from '../states'
import { PlanPage } from './plan-page'
import { TrialBanner } from './trial-banner'

vi.mock('@clerk/nextjs', () => import('~/test/fake-clerk'))
vi.mock('@clerk/nextjs/experimental', () => import('~/test/fake-clerk'))

const nav = vi.hoisted(() => ({ pathname: '/plan' }))
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }))

const DAY = 86_400_000
const REFUSED_HOME = `nemu_${'0'.repeat(32)}`
const soon = (days: number) => Date.now() + days * DAY - 1_000
const COMMUNITY = PLAN_CATALOG.community.name
const CLOUD = PLAN_CATALOG.supporter.name
const CLOUD_PLUS = PLAN_CATALOG.whale.name

beforeEach(() => {
    fakeClerk.reset()
    nav.pathname = '/plan'
})

afterEach(() => {
    vi.useRealTimers()
    clearRememberedControllerId()
})

function show(overview: PlanOverview, home: HomePlan) {
    const convex = new FakePlansConvex({ overview, home })
    renderWithController(
        <PlansHost convex={convex}>
            <TrialBanner />
            <PlanPage />
        </PlansHost>,
        new FakeController({
            controllerId: 'lake',
            acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        })
    )
    return convex
}

async function card(heading: string): Promise<HTMLElement> {
    const title = await screen.findByRole('heading', { name: heading })
    return title.closest('[data-slot=card]') as HTMLElement
}

async function facts(heading: string): Promise<Record<string, string>> {
    const terms = within(await card(heading)).getAllByRole('term')
    return Object.fromEntries(
        terms.map((term) => [
            term.textContent ?? '',
            term.nextElementSibling?.textContent ?? '',
        ])
    )
}

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const noButton = (name: string | RegExp) =>
    expect(screen.queryByRole('button', { name })).toBeNull()

const free = () =>
    show(fakePlanOverview('community'), fakeHomePlan('community', null))

describe('An Owner without a Plan', () => {
    it('sees what the Home has, and both Plans with their catalog prices', async () => {
        free()
        expect(await facts('Your Plan')).toEqual({ Plan: COMMUNITY })
        expect(await facts('Lake House')).toEqual({
            Plan: COMMUNITY,
            'Covered by': 'Not covered',
            Trial: 'Not started',
            'Remote access': `Needs a ${CLOUD} Plan`,
        })
        const price = (cents: number) =>
            `$${cents % 100 === 0 ? cents / 100 : (cents / 100).toFixed(2)}`
        const { supporter, whale } = PLAN_CATALOG
        expect(
            screen.getByText(`${price(supporter.monthlyCents)} a month`)
        ).toBeVisible()
        await userEvent.click(
            screen.getByRole('switch', { name: 'Bill yearly' })
        )
        expect(
            screen.getByText(`${price(supporter.annualCents)} a year`)
        ).toBeVisible()
        expect(
            screen.getByText(`${price(whale.annualCents)} a year`)
        ).toBeVisible()
    })

    it('starts the Trial only after confirming, and shows it once Convex does', async () => {
        const convex = free()
        await card('Lake House')
        await userEvent.click(button('Start Trial'))
        const dialog = screen.getByRole('alertdialog')
        expect(dialog).toHaveTextContent('30 days, with no card')
        expect(convex.calls).toEqual([])

        await userEvent.click(
            within(dialog).getByRole('button', { name: 'Start Trial' })
        )
        expect(convex.calls).toEqual([
            { name: 'plans:startTrial', args: { controllerId: 'lake' } },
        ])
        expect((await facts('Lake House'))['Covered by']).toBe('Not covered')

        act(() =>
            convex.show({
                home: fakeHomePlan('supporter', 'trial', {
                    trial: { state: 'active', endsAt: soon(30) },
                }),
            })
        )
        expect((await facts('Lake House')).Trial).toMatch(/^30 days left/)
        noButton('Start Trial')
    })

    it('says why the Trial didn’t start', async () => {
        const convex = free()
        convex.refusal = new Error('offline')
        await card('Lake House')
        await userEvent.click(button('Start Trial'))
        await userEvent.click(
            within(screen.getByRole('alertdialog')).getByRole('button', {
                name: 'Start Trial',
            })
        )
        expect(await screen.findByRole('alert')).toHaveTextContent(
            planRefusal(convex.refusal)
        )
        expect(button('Start Trial')).toBeEnabled()
    })

    it('offers neither Plans nor a Trial while both are switched off', async () => {
        show(
            fakePlanOverview('community', {
                billingEnabled: false,
                trialsEnabled: false,
            }),
            fakeHomePlan('community', null)
        )
        expect(await facts('Lake House')).not.toHaveProperty('Trial')
        noButton('Start Trial')
        noButton(/Subscribe/)
        expect(screen.queryByRole('heading', { name: 'Plans' })).toBeNull()
    })
})

describe('A Trial', () => {
    it('counts down without a warning while it has weeks left', async () => {
        show(
            fakePlanOverview('community'),
            fakeHomePlan('supporter', 'trial', {
                trial: { state: 'active', endsAt: soon(20) },
            })
        )
        expect(await facts('Lake House')).toMatchObject({
            Plan: CLOUD,
            'Covered by': 'Trial',
            'Remote access': 'On',
        })
        expect(screen.queryByText(/The Trial ends/)).toBeNull()
        expect(button(`Subscribe: ${CLOUD}`)).toBeEnabled()
    })

    it('warns on every page in its last week, and links here', async () => {
        nav.pathname = '/devices'
        show(
            fakePlanOverview('community'),
            fakeHomePlan('supporter', 'trial', {
                trial: { state: 'active', endsAt: soon(3) },
            })
        )
        expect(
            await screen.findByText('The Trial ends in 3 days')
        ).toBeVisible()
        expect(screen.getByRole('link', { name: 'See Plans' })).toHaveAttribute(
            'href',
            '/plan'
        )
    })

    it('can’t start again once it ended', async () => {
        const endsAt = soon(-2)
        show(
            fakePlanOverview('community'),
            fakeHomePlan('community', null, {
                trial: { state: 'used', endsAt },
            })
        )
        expect(await facts('Lake House')).toMatchObject({
            'Covered by': 'Not covered',
            Trial: `Ended ${formatPlanDate(endsAt)}`,
        })
        noButton('Start Trial')
        expect(button(`Subscribe: ${CLOUD}`)).toBeEnabled()
    })
})

describe('A paid Plan', () => {
    const renews = soon(20)

    it('shows its interval, its renewal date from Clerk, and what it covers', async () => {
        fakeClerk.has({
            plan: 'supporter',
            interval: 'annual',
            periodEnd: renews,
        })
        show(fakePlanOverview('supporter'), fakeHomePlan('supporter', 'plan'))
        expect(await facts('Your Plan')).toEqual({
            Plan: CLOUD,
            Billed: 'Yearly',
            Renews: formatPlanDate(renews),
            'Covered Home': 'Lake House',
            'Cloud backup storage': expect.stringMatching(/^240 MB of 1 GB$/),
        })
        expect(await facts('Lake House')).toMatchObject({
            'Covered by': 'Your Plan',
            'Cloud backups kept': `Newest ${PLAN_CATALOG.supporter.backupsPerHome}`,
        })
        expect(screen.getByText('Current')).toBeVisible()
        noButton(/Subscribe/)
    })

    it('says a payment is past due and where to pay', async () => {
        fakeClerk.has({ plan: 'supporter', status: 'past_due' })
        show(
            fakePlanOverview('community', {
                subscription: {
                    interval: 'month',
                    status: 'past_due',
                    periodEnd: null,
                    canceledAt: null,
                },
            }),
            fakeHomePlan('community', null, {
                trial: { state: 'used', endsAt: soon(-60) },
            })
        )
        expect(await facts('Your Plan')).toEqual({
            Plan: COMMUNITY,
            Payment: 'Past due',
        })
        expect(
            screen.getByRole('link', { name: 'Update payment' })
        ).toHaveAttribute('href', '/account/billing')
        expect(screen.queryByText(/Turning on/)).toBeNull()
        expect(button('Cancel Plan')).toBeEnabled()
        noButton(/Subscribe/)
    })

    it('asks before canceling, with the day it ends', async () => {
        fakeClerk.has({ plan: 'supporter', periodEnd: renews })
        show(fakePlanOverview('supporter'), fakeHomePlan('supporter', 'plan'))
        await card('Your Plan')
        await userEvent.click(button('Cancel Plan'))
        const dialog = screen.getByRole('alertdialog')
        expect(dialog).toHaveTextContent(`It ends on ${formatPlanDate(renews)}`)
        expect(fakeClerk.canceled).toEqual([])
        await userEvent.click(
            within(dialog).getByRole('button', { name: 'Cancel Plan' })
        )
        expect(fakeClerk.canceled).toEqual(['item_0_supporter'])
    })

    it('shows when a canceled Plan ends, and lets the Owner keep it', async () => {
        fakeClerk.has({
            plan: 'supporter',
            periodEnd: renews,
            canceled: true,
        })
        show(
            fakePlanOverview('supporter', {
                subscription: {
                    interval: 'month',
                    status: 'active',
                    periodEnd: renews,
                    canceledAt: 1,
                },
            }),
            fakeHomePlan('supporter', 'plan')
        )
        const shown = await facts('Your Plan')
        expect(shown.Ends).toBe(formatPlanDate(renews))
        expect(shown).not.toHaveProperty('Renews')
        noButton('Cancel Plan')
        await userEvent.click(button(`Keep Plan: ${CLOUD}`))
        expect(fakeClerk.checkout).toMatchObject({
            planId: 'cplan_supporter',
            planPeriod: 'month',
        })
    })

    it('lets the Owner choose which Home gets the only slot', async () => {
        fakeClerk.has({ plan: 'supporter', periodEnd: renews })
        const convex = show(
            fakePlanOverview('supporter', { names: ['Lake House', 'Cabin'] }),
            fakeHomePlan('supporter', 'plan')
        )
        expect(await facts('Your Plan')).toMatchObject({
            'Covered Home': 'Lake House',
            'Not covered': 'Cabin',
        })
        await userEvent.click(button('Change Home'))
        await userEvent.click(screen.getByRole('radio', { name: 'Cabin' }))
        await userEvent.click(button('Save'))
        expect(convex.calls).toEqual([
            {
                name: 'plans:chooseHomes',
                args: { controllerIds: ['home-1'] },
            },
        ])
        await waitFor(() => expect(button('Change Home')).toHaveFocus())
    })
})

describe('Someone else’s Plan', () => {
    it('is shown to another Owner, who can still buy their own', async () => {
        show(
            fakePlanOverview('community'),
            fakeHomePlan('whale', 'plan', { paidByYou: false })
        )
        expect(await facts('Lake House')).toMatchObject({
            Plan: CLOUD_PLUS,
            'Covered by': 'Another Owner’s Plan',
        })
        noButton('Start Trial')
        expect(button(`Subscribe: ${CLOUD}`)).toBeEnabled()
    })

    it('tells a Member who can change it, and no billing details', async () => {
        show(
            fakePlanOverview('community', { names: [] }),
            fakeHomePlan('supporter', 'plan', {
                role: 'member',
                paidByYou: false,
                backup: null,
            })
        )
        expect(await facts('Lake House')).toEqual({
            Plan: CLOUD,
            'Covered by': 'An Owner’s Plan',
            'Remote access': 'On',
        })
        expect(
            screen.getByText('An Owner of Lake House can change this.')
        ).toBeVisible()
        expect(screen.queryByRole('heading', { name: 'Your Plan' })).toBeNull()
        expect(screen.queryByText(/\$/)).toBeNull()
        expect(screen.queryAllByRole('button')).toEqual([])
    })
})

describe('Checkout', () => {
    async function subscribe() {
        await card('Your Plan')
        await userEvent.click(button(`Subscribe: ${CLOUD}`))
        await waitFor(() => expect(fakeClerk.checkout).not.toBeNull())
        act(() => fakeClerk.checkout?.onSubscriptionComplete())
    }

    it('grants nothing until Convex reports the Plan', async () => {
        const convex = free()
        await subscribe()
        expect(screen.getByText(`Turning on your ${CLOUD} Plan…`)).toBeVisible()
        expect(await facts('Your Plan')).toEqual({ Plan: COMMUNITY })
        expect(button(`Subscribe: ${CLOUD}`)).toBeDisabled()
        noButton('Start Trial')

        act(() => {
            fakeClerk.has({ plan: 'supporter', periodEnd: soon(30) })
            convex.show({
                overview: fakePlanOverview('supporter'),
                home: fakeHomePlan('supporter', 'plan'),
            })
        })
        expect(screen.queryByText(/Turning on/)).toBeNull()
        expect((await facts('Your Plan')).Plan).toBe(CLOUD)
    })

    it('still waits after a reload, because Clerk already has the Plan', async () => {
        fakeClerk.has({ plan: 'supporter', periodEnd: soon(30) })
        free()
        expect(
            await screen.findByText(`Turning on your ${CLOUD} Plan…`)
        ).toBeVisible()
    })

    it('offers a way out when the Plan is slow to arrive', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        const user = userEvent.setup({
            advanceTimers: (ms) => vi.advanceTimersByTime(ms),
        })
        fakeClerk.has({ plan: 'supporter', periodEnd: soon(30) })
        free()
        await screen.findByText(/Turning on/)
        await act(() => vi.advanceTimersByTimeAsync(60_000))
        expect(
            screen.getByText(`Your ${CLOUD} Plan isn’t on yet`)
        ).toBeVisible()
        const before = fakeClerk.revalidations
        await user.click(button('Try again'))
        expect(fakeClerk.revalidations).toBeGreaterThan(before)
        await user.click(button('Dismiss'))
        expect(screen.queryByText(/isn’t on yet/)).toBeNull()
    })
})

describe('Changing a Plan', () => {
    const renews = soon(20)
    const plus = (names: string[]) => {
        fakeClerk.has({ plan: 'whale', periodEnd: renews })
        return show(
            fakePlanOverview('whale', { names }),
            fakeHomePlan('whale', 'plan')
        )
    }
    const dialogFacts = async () => {
        const dialog = screen.getByRole('dialog')
        await within(dialog).findByText('Takes effect')
        return Object.fromEntries(
            within(dialog)
                .getAllByRole('term')
                .map((term) => [
                    term.textContent,
                    term.nextElementSibling?.textContent,
                ])
        )
    }

    it('shows an upgrade’s price, what is due and that it starts now', async () => {
        fakeClerk.has({ plan: 'supporter', periodEnd: renews })
        fakeClerk.dueNowCents = 789
        show(fakePlanOverview('supporter'), fakeHomePlan('supporter', 'plan'))
        await card('Your Plan')
        await userEvent.click(button(`Upgrade: ${CLOUD_PLUS}`))
        expect(await dialogFacts()).toEqual({
            Plan: CLOUD_PLUS,
            'New price': `$${(PLAN_CATALOG.whale.monthlyCents / 100).toFixed(2)} a month`,
            'Due today': '$7.89',
            'Takes effect': 'Now',
        })
        expect(fakeClerk.checkout).toBeNull()
        await userEvent.click(button('Continue to checkout'))
        await waitFor(() =>
            expect(fakeClerk.checkout).toMatchObject({
                planId: 'cplan_whale',
                planPeriod: 'month',
            })
        )
        act(() => fakeClerk.checkout?.onSubscriptionComplete())
        expect(
            screen.getByText(`Turning on your ${CLOUD_PLUS} Plan…`)
        ).toBeVisible()
        act(() => fakeClerk.checkout?.checkoutProps.onClose?.())
    })

    it('asks which Home to keep before a downgrade, then says when it starts', async () => {
        fakeClerk.startsAt = renews
        const convex = plus(['Lake House', 'Cabin', 'Studio'])
        await card('Your Plan')
        await userEvent.click(button(`Downgrade: ${CLOUD}`))
        expect(
            screen.getByRole('dialog', { name: 'Which Home stays covered?' })
        ).toBeVisible()
        expect(button('Continue')).toBeDisabled()
        await userEvent.click(screen.getByRole('radio', { name: 'Cabin' }))
        await userEvent.click(button('Continue'))

        expect(convex.calls).toEqual([
            {
                name: 'plans:chooseHomes',
                args: {
                    controllerIds: ['home-1', 'lake', 'home-2'],
                    changingTo: 'supporter',
                },
            },
        ])
        const shown = await dialogFacts()
        expect(shown['Takes effect']).toBe(formatPlanDate(renews))
        expect(shown).not.toHaveProperty('Due today')

        await userEvent.click(button('Continue to checkout'))
        await waitFor(() => expect(fakeClerk.checkout).not.toBeNull())
        act(() => fakeClerk.checkout?.onSubscriptionComplete())
        expect(screen.queryByText(/Turning on/)).toBeNull()
    })

    it('saves every Home picked for an upgrade, not only as many as the current Plan covers', async () => {
        fakeClerk.has({ plan: 'supporter', periodEnd: renews })
        const overview = fakePlanOverview('supporter', {
            names: ['Lake House', 'Cabin', 'Studio', 'Barn'],
        })
        const convex = show(
            {
                ...overview,
                homes: overview.homes.map((home) => ({
                    ...home,
                    covered: true,
                })),
            },
            fakeHomePlan('supporter', 'plan')
        )
        await card('Your Plan')
        await userEvent.click(button(`Upgrade: ${CLOUD_PLUS}`))
        for (const name of ['Cabin', 'Studio', 'Barn']) {
            await userEvent.click(screen.getByRole('checkbox', { name }))
        }
        await userEvent.click(button('Continue'))
        expect(convex.calls).toEqual([
            {
                name: 'plans:chooseHomes',
                args: {
                    controllerIds: ['home-1', 'home-2', 'home-3'],
                    changingTo: 'whale',
                },
            },
        ])
    })

    it('stays on the question when the choice can’t be saved', async () => {
        const convex = plus(['Lake House', 'Cabin'])
        convex.refusal = new Error('offline')
        await card('Your Plan')
        await userEvent.click(button(`Downgrade: ${CLOUD}`))
        await userEvent.click(screen.getByRole('radio', { name: 'Cabin' }))
        await userEvent.click(button('Continue'))
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t change the covered Homes'
        )
        expect(button('Continue')).toBeEnabled()
    })

    it('goes straight to the price when the Homes still fit', async () => {
        fakeClerk.startsAt = renews
        plus(['Lake House'])
        await card('Your Plan')
        await userEvent.click(button(`Downgrade: ${CLOUD}`))
        expect((await dialogFacts())['Takes effect']).toBe(
            formatPlanDate(renews)
        )
    })

    it('shows the yearly price before a switch, and needs the price to go on', async () => {
        fakeClerk.priceFails = true
        fakeClerk.has({ plan: 'supporter', periodEnd: renews })
        show(fakePlanOverview('supporter'), fakeHomePlan('supporter', 'plan'))
        await card('Your Plan')
        await userEvent.click(
            screen.getByRole('switch', { name: 'Bill yearly' })
        )
        await userEvent.click(button(`Switch to yearly: ${CLOUD}`))
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t load the new price'
        )
        expect(button('Continue to checkout')).toBeDisabled()

        fakeClerk.priceFails = false
        await userEvent.click(button('Try again'))
        expect((await dialogFacts())['New price']).toBe(
            `$${(PLAN_CATALOG.supporter.annualCents / 100).toFixed(2)} a year`
        )
    })

    it('shows a downgrade that is waiting for the period to end', async () => {
        fakeClerk.has(
            { plan: 'whale', periodEnd: renews, canceled: true },
            {
                plan: 'supporter',
                status: 'upcoming',
                periodStart: renews,
            }
        )
        show(
            fakePlanOverview('whale', {
                subscription: {
                    interval: 'month',
                    status: 'active',
                    periodEnd: renews,
                    canceledAt: 1,
                },
            }),
            fakeHomePlan('whale', 'plan')
        )
        expect((await facts('Your Plan')).Changes).toBe(
            `${CLOUD} · Monthly from ${formatPlanDate(renews)}`
        )
        expect(screen.getByText(`From ${formatPlanDate(renews)}`)).toBeVisible()
        expect(button(`Keep Plan: ${CLOUD_PLUS}`)).toBeEnabled()
    })

    it('returns focus to the button that opened the dialog', async () => {
        fakeClerk.has({ plan: 'supporter', periodEnd: renews })
        show(fakePlanOverview('supporter'), fakeHomePlan('supporter', 'plan'))
        await card('Your Plan')
        const upgrade = button(`Upgrade: ${CLOUD_PLUS}`)
        upgrade.focus()
        await userEvent.keyboard('{Enter}')
        await dialogFacts()
        await userEvent.keyboard('{Escape}')
        await waitFor(() => expect(upgrade).toHaveFocus())
    })
})

describe('When something is unavailable', () => {
    it('keeps the facts and turns purchases off while billing loads', async () => {
        fakeClerk.load()
        show(fakePlanOverview('supporter'), fakeHomePlan('supporter', 'plan'))
        expect(await facts('Your Plan')).toMatchObject({
            Plan: CLOUD,
            Renews: 'Loading…',
        })
        expect(button(`Upgrade: ${CLOUD_PLUS}`)).toBeDisabled()
        expect(screen.queryByText('Couldn’t load billing')).toBeNull()
    })

    it('says billing is unavailable and keeps the facts', async () => {
        fakeClerk.fail()
        show(fakePlanOverview('supporter'), fakeHomePlan('supporter', 'plan'))
        expect(await facts('Your Plan')).toMatchObject({
            Plan: CLOUD,
            Renews: 'Unknown',
            'Covered Home': 'Lake House',
        })
        expect(screen.getByText('Couldn’t load billing')).toBeVisible()
        noButton('Cancel Plan')
    })

    it('reads the Plan again after the servers failed', async () => {
        const convex = free()
        await card('Your Plan')
        act(() => convex.show({ overview: new Error('Server Error') }))
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t load your Plan'
        )
        const before = convex.reads.length
        convex.show({ overview: fakePlanOverview('community') })
        await userEvent.click(button('Try again'))
        expect(await facts('Your Plan')).toEqual({ Plan: COMMUNITY })
        expect(convex.reads.length).toBeGreaterThan(before)
    })
})

describe('When remote access is refused', () => {
    it.each([
        ['Start a Trial', fakeHomePlan('community', null)],
        [
            'See Plans',
            fakeHomePlan('community', null, {
                trial: { state: 'used', endsAt: soon(-2) },
            }),
        ],
    ])('offers “%s” on the refused page', async (label, home) => {
        setRememberedControllerId(REFUSED_HOME)
        renderWithController(
            <PlansHost
                convex={
                    new FakePlansConvex({
                        overview: fakePlanOverview('community'),
                        home,
                    })
                }
            >
                <UnreachableNotice description="Nothing loaded." />
            </PlansHost>,
            new FakeController({
                controllerId: REFUSED_HOME,
                lanReachable: false,
                relayReachable: true,
                relayCovered: false,
                acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
            })
        )
        expect(
            await screen.findByRole('link', { name: label })
        ).toHaveAttribute('href', '/plan')
    })
})
