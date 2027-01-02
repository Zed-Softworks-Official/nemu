import {
    BACKUP_GRACE_DAYS,
    type BillingInterval,
    PLAN_CATALOG,
    type Plan,
    type PlanChoice,
    TRIAL_DAYS,
    TRIAL_PLAN,
} from '@nemu/protocol/plans'
import type { FunctionReference } from 'convex/server'
import type { Confirmation } from './copy.ts'
import { formatStorage } from './system.ts'
import { convexErrorCode } from './transports/relay.ts'

export type { BillingInterval, PlanChoice }

export type PlanOverview = {
    plan: Plan
    billingEnabled: boolean
    trialsEnabled: boolean
    homeLimit: number
    subscription: {
        interval: BillingInterval
        status: 'active' | 'past_due'
        periodEnd: number | null
        ending: boolean
        next: PlanChoice | null
    } | null
    usedBytes: number
    allowedBytes: number
    homes: Array<{
        controllerId: string
        name: string
        covered: boolean
        chosen: boolean
    }>
}

export type HomePlan = {
    role: 'owner' | 'member'
    plan: Plan
    source: 'plan' | 'trial' | null
    paidByYou: boolean
    relayAllowed: boolean
    trial: { state: 'available' | 'active' | 'used'; endsAt: number | null }
    backup: {
        retention: number
        usedBytes: number
        allowedBytes: number
    } | null
}

export type PlansApi = {
    overview: FunctionReference<
        'query',
        'public',
        Record<string, never>,
        PlanOverview
    >
    home: FunctionReference<
        'query',
        'public',
        { controllerId: string },
        HomePlan
    >
}

export type PlanFact = { label: string; value: string }

export type PlanRenewal = {
    interval: BillingInterval | null
    renewsAt: number | 'loading' | 'unknown' | null
    endsAt: number | null
    next: { plan: Plan; interval: BillingInterval; startsAt: number } | null
}

const DAY_MS = 86_400_000
const TRIAL_ENDING_DAYS = 7

export const planName = (plan: Plan): string => PLAN_CATALOG[plan].name

export const planInSentence = (plan: Plan): string => `${planName(plan)} Plan`

export const intervalLabel: Record<BillingInterval, string> = {
    month: 'Monthly',
    annual: 'Yearly',
}

export function formatPlanDate(ms: number): string {
    return new Date(ms).toLocaleDateString(undefined, { dateStyle: 'medium' })
}

export function trialDaysLeft(endsAt: number, now: number): number {
    return Math.max(0, Math.ceil((endsAt - now) / DAY_MS))
}

const days = (count: number): string =>
    count === 1 ? '1 day' : `${count} days`

export const planCopy = {
    title: 'Plan',
    yourPlan: 'Your Plan',
    needsInternet: 'Your Plan appears here once Nemu is online.',
    ownersOnly: (home: string) => `An Owner of ${home} can change this.`,
    loadFailed: 'Couldn’t load your Plan',
    loadFailedDetail: 'Nemu’s servers didn’t answer.',
} as const

function trialFact(
    { trial, source }: HomePlan,
    options: { trialsEnabled: boolean; now: number }
): PlanFact | null {
    const label = 'Trial'
    if (source === 'plan') return null
    if (trial.state === 'available') {
        return options.trialsEnabled ? { label, value: 'Not started' } : null
    }
    if (trial.endsAt === null) return { label, value: 'Ended' }
    const date = formatPlanDate(trial.endsAt)
    if (trial.state === 'used' || trial.endsAt <= options.now) {
        return { label, value: `Ended ${date}` }
    }
    const left = trialDaysLeft(trial.endsAt, options.now)
    return { label, value: `${days(left)} left · ends ${date}` }
}

function coverage({ source, paidByYou, role }: HomePlan): string {
    if (source === 'trial') return 'Trial'
    if (source === null) return 'Not covered'
    if (paidByYou) return 'Your Plan'
    return role === 'owner' ? 'Another Owner’s Plan' : 'An Owner’s Plan'
}

const storageFact = (usedBytes: number, allowedBytes: number): PlanFact => ({
    label: 'Cloud backup storage',
    value: `${formatStorage(usedBytes)} of ${formatStorage(allowedBytes)}`,
})

export function homePlanFacts(
    home: HomePlan,
    options: { trialsEnabled: boolean; now: number }
): PlanFact[] {
    const trial = trialFact(home, options)
    return [
        { label: 'Plan', value: planName(home.plan) },
        { label: 'Covered by', value: coverage(home) },
        ...(trial ? [trial] : []),
        {
            label: 'Remote access',
            value: home.relayAllowed
                ? 'On'
                : `Needs a ${planInSentence(TRIAL_PLAN)}`,
        },
        ...(home.backup && home.source !== null
            ? [
                  {
                      label: 'Cloud backups kept',
                      value: `Newest ${home.backup.retention}`,
                  },
                  storageFact(home.backup.usedBytes, home.backup.allowedBytes),
              ]
            : []),
    ]
}

function renewalFact(renewal: PlanRenewal): PlanFact | null {
    const { next, endsAt, renewsAt } = renewal
    if (next) {
        return {
            label: 'Changes',
            value: `${planName(next.plan)} · ${intervalLabel[next.interval]} from ${formatPlanDate(next.startsAt)}`,
        }
    }
    if (endsAt !== null) return { label: 'Ends', value: formatPlanDate(endsAt) }
    if (renewsAt === null) return null
    if (renewsAt === 'loading') return { label: 'Renews', value: 'Loading…' }
    return {
        label: 'Renews',
        value: renewsAt === 'unknown' ? 'Unknown' : formatPlanDate(renewsAt),
    }
}

export const homeName = ({ name }: { name: string }): string =>
    name || 'Unnamed Home'

const homeNames = (homes: PlanOverview['homes']): string =>
    homes.map(homeName).join(', ')

export function accountPlanFacts(
    overview: PlanOverview,
    renewal: PlanRenewal = {
        interval: null,
        renewsAt: null,
        endsAt: overview.subscription?.periodEnd ?? null,
        next: null,
    }
): PlanFact[] {
    const facts: PlanFact[] = [
        { label: 'Plan', value: planName(overview.plan) },
    ]
    if (overview.subscription?.status === 'past_due') {
        facts.push({ label: 'Payment', value: 'Past due' })
    }
    if (overview.plan === 'community') return facts
    if (renewal.interval) {
        facts.push({ label: 'Billed', value: intervalLabel[renewal.interval] })
    }
    const renews = renewalFact(renewal)
    if (renews) facts.push(renews)
    const covered = overview.homes.filter((home) => home.covered)
    const uncovered = overview.homes.filter((home) => !home.covered)
    facts.push({
        label: covered.length > 1 ? 'Covered Homes' : 'Covered Home',
        value: covered.length > 0 ? homeNames(covered) : 'None',
    })
    if (uncovered.length > 0) {
        facts.push({ label: 'Not covered', value: homeNames(uncovered) })
    }
    facts.push(storageFact(overview.usedBytes, overview.allowedBytes))
    return facts
}

export function showsAccountPlan(
    overview: PlanOverview,
    role: HomePlan['role']
): boolean {
    return (
        role === 'owner' ||
        overview.homes.length > 0 ||
        overview.plan !== 'community' ||
        overview.subscription !== null
    )
}

export function canStartTrial(
    home: HomePlan,
    overview: Pick<PlanOverview, 'trialsEnabled'>
): boolean {
    return (
        overview.trialsEnabled &&
        home.role === 'owner' &&
        home.source === null &&
        home.trial.state === 'available'
    )
}

export function startTrialConfirmation(home: string): Confirmation {
    return {
        title: `Start the Trial for ${home}?`,
        body: `${home} gets the ${planInSentence(TRIAL_PLAN)} for ${TRIAL_DAYS} days, with no card. Each Home gets one Trial.`,
        action: 'Start Trial',
        busy: 'Starting…',
    }
}

export function cancelPlanConfirmation(options: {
    plan: Plan
    endsAt: number | null
}): Confirmation {
    const { plan, endsAt } = options
    return {
        title: `Cancel the ${planInSentence(plan)}?`,
        body: `It ends ${endsAt === null ? 'now' : `on ${formatPlanDate(endsAt)}`}. Homes that only it covers then lose remote access, and their Cloud backups are deleted ${BACKUP_GRACE_DAYS} days later.`,
        action: 'Cancel Plan',
        busy: 'Canceling…',
    }
}

export function trialEndingNotice(
    home: HomePlan,
    now: number
): { title: string; description: string } | null {
    const { endsAt } = home.trial
    if (home.role !== 'owner' || home.source !== 'trial' || endsAt === null) {
        return null
    }
    const left = trialDaysLeft(endsAt, now)
    if (left === 0 || left > TRIAL_ENDING_DAYS) return null
    return {
        title: `The Trial ends in ${days(left)}`,
        description: `Remote access and Cloud backups stop on ${formatPlanDate(endsAt)}.`,
    }
}

const PLAN_REFUSALS: Readonly<Record<string, string>> = {
    forbidden: 'Only an Owner of the Home can do this.',
    too_many_homes: 'Your Plan doesn’t cover that many Homes.',
    trial_used: 'This Home has already had its Trial.',
    trials_off: 'Trials aren’t available right now.',
}

export function planRefusal(error: unknown): string {
    return (
        PLAN_REFUSALS[convexErrorCode(error) ?? ''] ??
        `${planCopy.loadFailedDetail} Try again.`
    )
}
