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
import { useSyncExternalStore } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    CHECKOUT_URL,
    FakePlansConvex,
    PlansHost,
    PORTAL_URL,
} from '~/test/fake-plans'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { UnreachableNotice } from '../states'
import { PlanPage } from './plan-page'
import { PlanWithoutHome, SubscriptionLink } from './plan-without-home'
import { TrialBanner } from './trial-banner'

vi.mock('@clerk/nextjs', () => import('~/test/fake-clerk'))

const nav = vi.hoisted(() => ({
    pathname: '/plan',
    leave: vi.fn<(url: string) => void>(),
}))
vi.mock('~/lib/navigate-away', () => ({
    navigateAway: (url: string) => nav.leave(url),
}))

const address = vi.hoisted(() => {
    const readers = new Set<() => void>()
    const replace = window.history.replaceState.bind(window.history)
    window.history.replaceState = (...entry) => {
        replace(...entry)
        for (const read of readers) read()
    }
    return {
        query: () => window.location.search,
        subscribe: (read: () => void) => {
            readers.add(read)
            return () => readers.delete(read)
        },
    }
})
vi.mock('next/navigation', () => ({
    usePathname: () => nav.pathname,
    useSearchParams: () =>
        new URLSearchParams(
            useSyncExternalStore(address.subscribe, address.query)
        ),
}))

const DAY = 86_400_000
const REFUSED_HOME = `nemu_${'0'.repeat(32)}`
const soon = (days: number) => Date.now() + days * DAY - 1_000
const COMMUNITY = PLAN_CATALOG.community.name
const CLOUD = PLAN_CATALOG.supporter.name
const CLOUD_PLUS = PLAN_CATALOG.whale.name

beforeEach(() => {
    nav.pathname = '/plan'
    nav.leave.mockClear()
    window.history.replaceState(null, '', '/plan')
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

const refuse = (code: string) =>
    Object.assign(new Error(code), { data: { code } })
const PLAN_PAGE = `${window.location.origin}/plan`
const openPortal = {
    name: 'billing:portal',
    args: { returnTo: PLAN_PAGE },
}

const free = (changes: Parameters<typeof fakePlanOverview>[1] = {}) =>
    show(
        fakePlanOverview('community', changes),
        fakeHomePlan('community', null)
    )
const paid = (
    plan: 'supporter' | 'whale',
    changes: Parameters<typeof fakePlanOverview>[1] = {}
) => show(fakePlanOverview(plan, changes), fakeHomePlan(plan, 'plan'))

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

describe('Cloud backups kept by another deployment', () => {
    const whale = (used: number) => ({
        overview: fakePlanOverview('whale', { usedBytes: used }),
        home: fakeHomePlan('whale', 'plan', {
            backup: {
                retention: 30,
                usedBytes: used,
                allowedBytes: 3_000_000_000,
            },
        }),
    })
    const showBoth = (stored: { overview?: unknown; home?: unknown }) => {
        const backups = new FakePlansConvex(whale(0))
        backups.show(stored)
        renderWithController(
            <PlansHost backups={backups} convex={new FakePlansConvex(whale(0))}>
                <PlanPage />
            </PlansHost>,
            new FakeController({
                controllerId: 'lake',
                acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
            })
        )
        return backups
    }
    const storage = async (heading: string) =>
        (await facts(heading))['Cloud backup storage']

    it('count towards the storage shown, and follow new backups', async () => {
        const backups = showBoth(whale(2_500_000))
        await waitFor(async () => {
            expect(await storage('Your Plan')).toMatch(/^2\.5 MB of /)
            expect(await storage('Lake House')).toBe('2.5 MB of 3 GB')
        })

        act(() => backups.show(whale(5_000_000)))
        expect(await storage('Your Plan')).toMatch(/^5 MB of /)
        expect(await storage('Lake House')).toBe('5 MB of 3 GB')
    })

    it('leave the storage out while it can’t be read', async () => {
        showBoth({
            overview: new Error('offline'),
            home: new Error('offline'),
        })
        expect(await facts('Lake House')).toMatchObject({
            'Cloud backups kept': 'Newest 30',
        })
        expect(await storage('Lake House')).toBeUndefined()
        expect(await storage('Your Plan')).toBeUndefined()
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

    it('shows its interval, its renewal date, and what it covers', async () => {
        paid('supporter', {
            subscription: { interval: 'annual', periodEnd: renews },
        })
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
        noButton(/^Keep/)
    })

    it('opens the payments page for receipts and the card', async () => {
        const convex = paid('supporter')
        await card('Your Plan')
        await userEvent.click(button('Manage payments'))
        expect(convex.calls).toEqual([openPortal])
        expect(nav.leave).toHaveBeenCalledExactlyOnceWith(PORTAL_URL)
    })

    it('says a payment is past due, and offers to fix it or cancel', async () => {
        const convex = show(
            fakePlanOverview('community', {
                subscription: { status: 'past_due' },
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
            screen.getAllByRole('button').map((each) => each.textContent)
        ).toEqual(['Update payment', 'Cancel Plan'])

        convex.refusal = refuse('billing_unavailable')
        await userEvent.click(button('Update payment'))
        expect(await screen.findByRole('alert')).toHaveTextContent(
            planRefusal(convex.refusal)
        )
        expect(nav.leave).not.toHaveBeenCalled()

        convex.refusal = null
        await userEvent.click(button('Update payment'))
        expect(convex.calls).toEqual([openPortal, openPortal])
        expect(nav.leave).toHaveBeenCalledExactlyOnceWith(PORTAL_URL)
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it('asks before canceling an unpaid Plan, which ends now', async () => {
        const convex = show(
            fakePlanOverview('community', {
                subscription: { status: 'past_due' },
            }),
            fakeHomePlan('community', null)
        )
        await card('Your Plan')
        await userEvent.click(button('Cancel Plan'))
        const dialog = screen.getByRole('alertdialog')
        expect(dialog).toHaveTextContent('It ends now')
        expect(convex.calls).toEqual([])
        convex.refusal = new Error('offline')
        await userEvent.click(
            within(dialog).getByRole('button', { name: 'Cancel Plan' })
        )
        expect(convex.calls).toEqual([{ name: 'billing:cancel', args: {} }])
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t cancel the Plan'
        )
    })

    it('asks before canceling, with the day it ends', async () => {
        const convex = paid('supporter', {
            subscription: { periodEnd: renews },
        })
        await card('Your Plan')
        await userEvent.click(button('Cancel Plan'))
        const dialog = screen.getByRole('alertdialog')
        expect(dialog).toHaveTextContent(`It ends on ${formatPlanDate(renews)}`)
        expect(convex.calls).toEqual([])
        await userEvent.click(
            within(dialog).getByRole('button', { name: 'Cancel Plan' })
        )
        expect(convex.calls).toEqual([{ name: 'billing:cancel', args: {} }])
    })

    it('says why the Plan couldn’t be canceled', async () => {
        const convex = paid('supporter')
        convex.refusal = new Error('offline')
        await card('Your Plan')
        await userEvent.click(button('Cancel Plan'))
        await userEvent.click(
            within(screen.getByRole('alertdialog')).getByRole('button', {
                name: 'Cancel Plan',
            })
        )
        expect(await screen.findByRole('alert')).toHaveTextContent(
            `Couldn’t cancel the Plan${planRefusal(convex.refusal)}`
        )
        expect(button('Cancel Plan')).toBeEnabled()
    })

    it('shows when a canceled Plan ends, and only lets the Owner keep it', async () => {
        const convex = paid('supporter', {
            subscription: { periodEnd: renews, ending: true },
        })
        const shown = await facts('Your Plan')
        expect(shown.Ends).toBe(formatPlanDate(renews))
        expect(shown).not.toHaveProperty('Renews')
        noButton('Cancel Plan')
        noButton(/Upgrade|Switch|Subscribe/)
        await userEvent.click(
            screen.getByRole('switch', { name: 'Bill yearly' })
        )
        noButton(/Upgrade|Switch|Subscribe/)

        const release = convex.hold()
        await userEvent.dblClick(button(`Keep ${CLOUD} Plan`))
        expect(button('Keeping…')).toBeDisabled()
        expect(button('Manage payments')).toBeDisabled()
        await act(async () => release())
        expect(convex.calls).toEqual([{ name: 'billing:keep', args: {} }])
        act(() =>
            convex.show({
                overview: fakePlanOverview('supporter', {
                    subscription: { periodEnd: renews },
                }),
            })
        )
        expect((await facts('Your Plan')).Renews).toBe(formatPlanDate(renews))
        expect(button('Cancel Plan')).toBeEnabled()
        expect(button(`Upgrade: ${CLOUD_PLUS}`)).toBeEnabled()
    })

    it('from before Polar is shown without a control that would fail', async () => {
        paid('supporter', { subscription: null })
        const shown = await facts('Your Plan')
        expect(shown.Plan).toBe(CLOUD)
        expect(shown['Covered Home']).toBe('Lake House')
        expect(shown).not.toHaveProperty('Renews')
        expect(screen.queryAllByRole('button')).toEqual([])
        expect(screen.queryByRole('heading', { name: 'Plans' })).toBeNull()
    })

    it('can still be managed while nothing is for sale', async () => {
        paid('supporter', { billingEnabled: false })
        await card('Your Plan')
        expect(button('Manage payments')).toBeEnabled()
        expect(button('Cancel Plan')).toBeEnabled()
        expect(screen.queryByRole('heading', { name: 'Plans' })).toBeNull()
    })

    it('lets the Owner choose which Home gets the only slot', async () => {
        const convex = paid('supporter', { names: ['Lake House', 'Cabin'] })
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

describe('Without a Home', () => {
    const showWithoutHome = (overview: PlanOverview) => {
        const convex = new FakePlansConvex({
            overview: { ...overview, homes: [] },
            home: new Error('no Home') as never,
        })
        renderWithController(
            <PlansHost convex={convex}>
                <PlanWithoutHome />
                <SubscriptionLink />
            </PlansHost>,
            new FakeController({ controllerId: 'lake' })
        )
        return convex
    }

    it('a Plan can still be canceled', async () => {
        const convex = showWithoutHome(fakePlanOverview('supporter'))
        expect((await facts('Your Plan')).Plan).toBe(CLOUD)
        expect(
            screen.getByRole('link', { name: 'Manage your Plan' })
        ).toHaveAttribute('href', '/plan')
        await userEvent.click(button('Cancel Plan'))
        await userEvent.click(
            within(screen.getByRole('alertdialog')).getByRole('button', {
                name: 'Cancel Plan',
            })
        )
        expect(convex.calls).toEqual([{ name: 'billing:cancel', args: {} }])
    })

    it('an unpaid Plan can still be paid', async () => {
        showWithoutHome(
            fakePlanOverview('community', {
                subscription: { status: 'past_due' },
            })
        )
        await card('Your Plan')
        await userEvent.click(button('Update payment'))
        expect(nav.leave).toHaveBeenCalledWith(PORTAL_URL)
    })

    it('setup doesn’t link to a Plan nobody pays for', async () => {
        showWithoutHome(fakePlanOverview('community'))
        await card('Your Plan')
        expect(
            screen.queryByRole('link', { name: 'Manage your Plan' })
        ).toBeNull()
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

describe('Buying a Plan', () => {
    const buy = (plan: string, interval: string) => ({
        name: 'billing:checkout',
        args: { plan, interval, returnTo: PLAN_PAGE },
    })

    it('goes to checkout once, however often it is clicked', async () => {
        const convex = free()
        await card('Your Plan')
        const release = convex.hold()
        await userEvent.dblClick(button(`Subscribe: ${CLOUD}`))
        expect(button('Opening checkout…')).toBeDisabled()
        expect(button(`Subscribe: ${CLOUD_PLUS}`)).toBeDisabled()
        await act(async () => release())
        expect(convex.calls).toEqual([buy('supporter', 'month')])
        expect(nav.leave).toHaveBeenCalledExactlyOnceWith(CHECKOUT_URL)
        expect(button('Opening checkout…')).toBeDisabled()
    })

    it('buys the yearly price when that is the one shown', async () => {
        const convex = free()
        await card('Your Plan')
        await userEvent.click(
            screen.getByRole('switch', { name: 'Bill yearly' })
        )
        await userEvent.click(button(`Subscribe: ${CLOUD_PLUS}`))
        expect(convex.calls).toEqual([buy('whale', 'annual')])
    })

    it('asks which Home to cover first when there are too many', async () => {
        const convex = free({ names: ['Lake House', 'Cabin'] })
        await card('Your Plan')
        await userEvent.click(button(`Subscribe: ${CLOUD}`))
        expect(
            screen.getByRole('dialog', { name: 'Which Home should it cover?' })
        ).toBeVisible()
        expect(button('Continue to checkout')).toBeDisabled()
        await userEvent.click(screen.getByRole('radio', { name: 'Cabin' }))
        await userEvent.click(button('Continue to checkout'))
        expect(convex.calls).toEqual([
            {
                name: 'plans:chooseHomes',
                args: { controllerIds: ['home-1'], changingTo: 'supporter' },
            },
            buy('supporter', 'month'),
        ])
        expect(nav.leave).toHaveBeenCalledExactlyOnceWith(CHECKOUT_URL)
    })

    it('says why checkout didn’t open', async () => {
        const convex = free()
        convex.refusal = refuse('billing_email_unverified')
        await card('Your Plan')
        await userEvent.click(button(`Subscribe: ${CLOUD}`))
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Couldn’t open checkoutVerify your email in your Account first.'
        )
        expect(nav.leave).not.toHaveBeenCalled()
        expect(button(`Subscribe: ${CLOUD}`)).toBeEnabled()
    })

    it('can be tried again by someone who goes back without paying', async () => {
        free()
        await card('Your Plan')
        await userEvent.click(button(`Subscribe: ${CLOUD}`))
        expect(button('Opening checkout…')).toBeDisabled()
        act(() => {
            window.dispatchEvent(
                new PageTransitionEvent('pageshow', { persisted: true })
            )
        })
        expect(button(`Subscribe: ${CLOUD}`)).toBeEnabled()
        expect(screen.queryByText(/Turning on/)).toBeNull()
    })
})

describe('Coming back from checkout', () => {
    const REFRESH = { name: 'billing:refresh', args: {} }
    const returnPaid = () =>
        window.history.replaceState(null, '', '/plan?checkout=done')

    it('claims nothing for someone who didn’t pay', async () => {
        const convex = free()
        expect(await facts('Your Plan')).toEqual({ Plan: COMMUNITY })
        expect(screen.queryByText(/Turning on/)).toBeNull()
        expect(button(`Subscribe: ${CLOUD}`)).toBeEnabled()
        expect(convex.calls).toEqual([])
    })

    it('waits until Convex reports the Plan, then tidies the address', async () => {
        returnPaid()
        const convex = free()
        expect(await screen.findByText('Turning on your Plan…')).toBeVisible()
        expect(convex.calls).toEqual([REFRESH])
        expect(await facts('Your Plan')).toEqual({ Plan: COMMUNITY })
        expect(button(`Subscribe: ${CLOUD}`)).toBeDisabled()
        noButton('Start Trial')
        expect(window.location.search).toBe('?checkout=done')

        act(() =>
            convex.show({
                overview: fakePlanOverview('supporter'),
                home: fakeHomePlan('supporter', 'plan'),
            })
        )
        expect(screen.queryByText(/Turning on/)).toBeNull()
        expect((await facts('Your Plan')).Plan).toBe(CLOUD)
        expect(window.location.search).toBe('')
    })

    it('doesn’t wait for a Plan that is already on', async () => {
        returnPaid()
        paid('supporter')
        await card('Your Plan')
        expect(screen.queryByText(/Turning on/)).toBeNull()
        expect(window.location.search).toBe('')
    })

    it('offers a way out when the Plan is slow to arrive', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true })
        const user = userEvent.setup({
            advanceTimers: (ms) => vi.advanceTimersByTime(ms),
        })
        returnPaid()
        const convex = free()
        await screen.findByText(/Turning on/)
        await act(() => vi.advanceTimersByTimeAsync(60_000))
        expect(screen.getByText('Your Plan isn’t on yet')).toBeVisible()
        expect(button(`Subscribe: ${CLOUD}`)).toBeDisabled()

        convex.refusal = refuse('billing_unavailable')
        await user.click(button('Try again'))
        expect(convex.calls).toEqual([REFRESH, REFRESH])
        expect(
            await screen.findByText(planRefusal(convex.refusal))
        ).toBeVisible()

        await user.click(button('Dismiss'))
        expect(screen.queryByText(/isn’t on yet/)).toBeNull()
        expect(window.location.search).toBe('')
        expect(button(`Subscribe: ${CLOUD}`)).toBeEnabled()
    })
})

describe('Changing a Plan', () => {
    const renews = soon(20)
    const subscription = { periodEnd: renews }
    const change = (plan: string, interval: string, now = true) => ({
        name: 'billing:changePlan',
        args: { plan, interval, now },
    })
    const dialogFacts = () => {
        const terms = within(screen.getByRole('dialog')).getAllByRole('term')
        return Object.fromEntries(
            terms.map((term) => [
                term.textContent,
                term.nextElementSibling?.textContent,
            ])
        )
    }

    it('says an upgrade starts now and is charged today, then makes it once', async () => {
        const convex = paid('supporter', { subscription })
        await card('Your Plan')
        await userEvent.click(button(`Upgrade: ${CLOUD_PLUS}`))
        const dialog = screen.getByRole('dialog', {
            name: `Upgrade to ${CLOUD_PLUS}?`,
        })
        expect(dialog).toHaveTextContent(
            'The difference for the rest of this period is charged to your card today.'
        )
        expect(dialogFacts()).toEqual({
            Plan: CLOUD_PLUS,
            'New price': '$12 a month before tax',
            Starts: 'Now',
        })
        expect(convex.calls).toEqual([])

        const release = convex.hold()
        await userEvent.dblClick(button('Upgrade'))
        expect(button('Upgrading…')).toBeDisabled()
        await userEvent.keyboard('{Escape}')
        expect(dialog).toBeVisible()
        await act(async () => release())
        expect(convex.calls).toEqual([change('whale', 'month')])
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('keeps the Plan and says so when the card is refused', async () => {
        const convex = paid('supporter', { subscription })
        convex.refusal = refuse('payment_failed')
        await card('Your Plan')
        await userEvent.click(button(`Upgrade: ${CLOUD_PLUS}`))
        await userEvent.click(button('Upgrade'))
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'The payment didn’t go through, so your Plan hasn’t changed.'
        )
        expect(button('Upgrade')).toBeEnabled()
    })

    it('closes when the change went through though the answer was lost', async () => {
        const convex = paid('supporter', { subscription })
        convex.refusal = new Error('Connection lost')
        await card('Your Plan')
        await userEvent.click(button(`Upgrade: ${CLOUD_PLUS}`))
        await userEvent.click(button('Upgrade'))
        await screen.findByRole('alert')
        act(() => convex.show({ overview: fakePlanOverview('whale') }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('asks which Home to keep before a downgrade, then says when it starts', async () => {
        const convex = paid('whale', {
            names: ['Lake House', 'Cabin', 'Studio'],
            subscription,
        })
        await card('Your Plan')
        await userEvent.click(button(`Downgrade: ${CLOUD}`))
        expect(
            screen.getByRole('dialog', { name: 'Which Home stays covered?' })
        ).toBeVisible()
        expect(button('Continue')).toBeDisabled()
        await userEvent.click(screen.getByRole('radio', { name: 'Cabin' }))
        await userEvent.click(button('Continue'))
        const chosen = {
            name: 'plans:chooseHomes',
            args: {
                controllerIds: ['home-1', 'lake', 'home-2'],
                changingTo: 'supporter',
            },
        }
        expect(convex.calls).toEqual([chosen])

        expect(
            screen.getByRole('dialog', { name: `Downgrade to ${CLOUD}?` })
        ).toHaveTextContent(
            `Nothing is charged today. You keep your current Plan until ${formatPlanDate(renews)}.`
        )
        expect(dialogFacts()).toEqual({
            Plan: CLOUD,
            'New price': '$6.50 a month before tax',
            Starts: formatPlanDate(renews),
        })
        await userEvent.click(button('Downgrade'))
        expect(convex.calls).toEqual([
            chosen,
            change('supporter', 'month', false),
        ])
    })

    it('saves every Home picked for an upgrade, not only as many as the current Plan covers', async () => {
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
        const convex = paid('whale', { names: ['Lake House', 'Cabin'] })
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

    it('charges a switch to yearly today, less what is left of the month', async () => {
        const convex = paid('supporter', { subscription })
        await card('Your Plan')
        await userEvent.click(
            screen.getByRole('switch', { name: 'Bill yearly' })
        )
        await userEvent.click(button(`Switch to yearly: ${CLOUD}`))
        expect(screen.getByRole('dialog')).toHaveTextContent(
            'Your card is charged the new price today, less what’s left of your current Plan.'
        )
        expect(dialogFacts()).toMatchObject({
            'New price': '$66 a year before tax',
            Starts: 'Now',
        })
        await userEvent.click(button('Switch'))
        expect(convex.calls).toEqual([change('supporter', 'annual')])
    })

    it('starts a switch to monthly when the paid year is over', async () => {
        paid('supporter', {
            subscription: { ...subscription, interval: 'annual' },
        })
        await card('Your Plan')
        await userEvent.click(
            screen.getByRole('switch', { name: 'Bill yearly' })
        )
        await userEvent.click(button(`Switch to monthly: ${CLOUD}`))
        expect(dialogFacts().Starts).toBe(formatPlanDate(renews))
    })

    it('doesn’t say a yearly Plan’s upgrade to a monthly one is charged when credit covers it', async () => {
        paid('supporter', {
            subscription: { ...subscription, interval: 'annual' },
        })
        await card('Your Plan')
        await userEvent.click(
            screen.getByRole('switch', { name: 'Bill yearly' })
        )
        await userEvent.click(button(`Upgrade: ${CLOUD_PLUS}`))
        expect(screen.getByRole('dialog')).toHaveTextContent(
            'Your card is charged today only if that isn’t enough'
        )
    })

    it('shows a downgrade that is waiting, and offers to undo it or cancel', async () => {
        const convex = paid('whale', {
            subscription: {
                ...subscription,
                next: { plan: 'supporter', interval: 'month' },
            },
        })
        expect((await facts('Your Plan')).Changes).toBe(
            `${CLOUD} · Monthly from ${formatPlanDate(renews)}`
        )
        expect(screen.getByText(`From ${formatPlanDate(renews)}`)).toBeVisible()
        expect(button('Cancel Plan')).toBeEnabled()
        noButton(/Upgrade|Downgrade|Switch|Subscribe/)
        await userEvent.click(button(`Keep ${CLOUD_PLUS} Plan`))
        expect(convex.calls).toEqual([{ name: 'billing:keep', args: {} }])
    })

    it('returns focus to the button that opened the dialog', async () => {
        paid('supporter', { subscription })
        await card('Your Plan')
        const upgrade = button(`Upgrade: ${CLOUD_PLUS}`)
        upgrade.focus()
        await userEvent.keyboard('{Enter}')
        expect(screen.getByRole('dialog')).toBeVisible()
        await userEvent.keyboard('{Escape}')
        await waitFor(() => expect(upgrade).toHaveFocus())
    })
})

describe('When something is unavailable', () => {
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
