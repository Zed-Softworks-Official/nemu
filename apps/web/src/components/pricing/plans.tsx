'use client'

import {
    PLAN_CATALOG,
    PLANS,
    type Plan,
    type PlanOffer,
} from '@nemu/protocol/plans'
import { Card } from '@nemu/ui/components/card'
import { Switch } from '@nemu/ui/components/switch'
import { useId, useState } from 'react'
import { formatPrice } from '~/lib/format-price'

type Interval = 'month' | 'year'

const BYTES_PER_GB = 1_000_000_000

const summaries: Record<Plan, string> = {
    community: 'Everything that runs in your home.',
    supporter: 'Reach your Home from anywhere, and keep a copy safe.',
    whale: 'The same services for more Homes, with more backups.',
}

const support: Record<Plan, string> = {
    community: 'Help from the docs and the community',
    supporter: 'Email support, with a target of 2 business days',
    whale: 'First in the email support queue, with a target of 1 business day',
}

function priceNote(offer: PlanOffer, interval: Interval) {
    if (offer.monthlyCents === 0) return 'No subscription'
    if (interval === 'month')
        return `Or ${formatPrice(offer.annualCents)} a year`
    const saved = offer.monthlyCents * 12 - offer.annualCents
    return `${formatPrice(saved)} less than paying monthly`
}

function localFeatures() {
    return [
        'Control on your Home network',
        'Automations and History',
        'Everyone in your household',
        'Backups you save as a file',
    ]
}

function hostedFeatures(offer: PlanOffer) {
    const storage = `${offer.homeBytes / BYTES_PER_GB}\u00a0GB`
    return [
        offer.homes === 1
            ? 'Covers 1 Home'
            : `Covers up to ${offer.homes} Homes`,
        'Remote access through the encrypted Relay',
        offer.homes === 1
            ? `${offer.backupsPerHome} Cloud backups, up to ${storage}`
            : `${offer.backupsPerHome} Cloud backups for each Home, up to ${storage} a Home`,
        'Push notifications for Owners about Controller health',
    ]
}

export function Plans() {
    const [interval, setInterval] = useState<Interval>('month')
    const switchId = useId()

    return (
        <div className="not-typeset">
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 pb-4">
                <label
                    className="flex min-h-11 cursor-pointer items-center gap-3 font-medium"
                    htmlFor={switchId}
                >
                    <Switch
                        checked={interval === 'year'}
                        id={switchId}
                        onCheckedChange={(annual) =>
                            setInterval(annual ? 'year' : 'month')
                        }
                    />
                    Bill annually
                </label>
                <p className="text-muted-foreground text-sm">
                    Prices are in US dollars, before tax.
                </p>
            </div>
            <Card className="grid gap-0 divide-y divide-border py-0 lg:grid-cols-3 lg:divide-x lg:divide-y-0">
                {PLANS.map((plan) => (
                    <PlanColumn interval={interval} key={plan} plan={plan} />
                ))}
            </Card>
        </div>
    )
}

function PlanColumn({ interval, plan }: { interval: Interval; plan: Plan }) {
    const nameId = useId()
    const offer = PLAN_CATALOG[plan]
    const paid = offer.monthlyCents > 0
    const cents = interval === 'year' ? offer.annualCents : offer.monthlyCents
    const features = paid ? hostedFeatures(offer) : localFeatures()

    return (
        <section aria-labelledby={nameId} className="p-6 lg:p-8">
            <h2 className="font-semibold text-xl tracking-tight" id={nameId}>
                {offer.name}
            </h2>
            <p className="mt-1 text-base text-muted-foreground leading-relaxed lg:min-h-13">
                {summaries[plan]}
            </p>
            <p className="mt-6">
                <span className="font-semibold text-4xl tabular-nums tracking-tight">
                    {formatPrice(cents)}
                </span>
                {paid ? (
                    <span className="text-base text-muted-foreground">
                        {` a ${interval}`}
                    </span>
                ) : null}
            </p>
            <p className="mt-1 text-muted-foreground tabular-nums">
                {priceNote(offer, interval)}
            </p>
            <p className="mt-8 font-medium text-base">
                {paid
                    ? `Everything in ${PLAN_CATALOG.community.name}, plus`
                    : 'Free for every Home'}
            </p>
            <ul className="mt-3 flex flex-col gap-3 text-base text-muted-foreground leading-relaxed">
                {[...features, support[plan]].map((feature) => (
                    <li key={feature}>{feature}</li>
                ))}
            </ul>
        </section>
    )
}
