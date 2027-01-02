'use client'

import noteTake from '@nemu/assets/emotes/note-take.png'
import sparkle from '@nemu/assets/emotes/sparkle.png'
import star from '@nemu/assets/emotes/star.png'
import {
    PLAN_CATALOG,
    PLANS,
    type Plan,
    type PlanOffer,
} from '@nemu/protocol/plans'
import { Card } from '@nemu/ui/components/card'
import { Switch } from '@nemu/ui/components/switch'
import { cn } from '@nemu/ui/lib/utils'
import { CheckIcon } from 'lucide-react'
import Image from 'next/image'
import { useId, useState } from 'react'
import { formatPrice } from '~/lib/format-price'

type Interval = 'month' | 'year'

const BYTES_PER_GB = 1_000_000_000

const LIT_PLAN: Plan = 'supporter'

const stickers = { community: noteTake, supporter: star, whale: sparkle }

const support: Record<Plan, string> = {
    community: 'Docs',
    supporter: 'Email',
    whale: 'Priority',
}

const hosted = (offer: PlanOffer) => offer.homes > 0

const rows: Array<{
    label: string
    value: (offer: PlanOffer, plan: Plan) => string | number | boolean
}> = [
    { label: 'Control at home', value: () => true },
    { label: 'Automations and History', value: () => true },
    { label: 'Remote access', value: hosted },
    { label: 'Health alerts', value: hosted },
    { label: 'Homes covered', value: (offer) => offer.homes },
    { label: 'Cloud backups per Home', value: (offer) => offer.backupsPerHome },
    {
        label: 'Backup storage per Home',
        value: (offer) =>
            offer.homeBytes && `${offer.homeBytes / BYTES_PER_GB}\u00a0GB`,
    },
    { label: 'Support', value: (_, plan) => support[plan] },
]

const column = (plan: Plan) =>
    plan === LIT_PLAN && 'border-primary/25 border-x bg-primary/10'

export function Plans() {
    const [interval, setInterval] = useState<Interval>('month')
    const switchId = useId()

    return (
        <div className="not-typeset">
            <label
                className="flex min-h-11 w-fit cursor-pointer items-center gap-3 pb-4 font-medium text-base"
                htmlFor={switchId}
            >
                <Switch
                    checked={interval === 'year'}
                    id={switchId}
                    onCheckedChange={(annual) =>
                        setInterval(annual ? 'year' : 'month')
                    }
                />
                Pay yearly
            </label>
            <Card className="py-0">
                <table className="w-full table-fixed border-collapse text-center text-sm sm:text-base">
                    <caption className="sr-only">
                        What each Plan costs and includes
                    </caption>
                    <colgroup>
                        <col className="w-[31%]" />
                        <col />
                        <col />
                        <col />
                    </colgroup>
                    <thead>
                        <tr className="border-border border-b">
                            <td />
                            {PLANS.map((plan) => (
                                <PlanHeader
                                    interval={interval}
                                    key={plan}
                                    plan={plan}
                                />
                            ))}
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                        {rows.map(({ label, value }) => (
                            <tr key={label}>
                                <th
                                    className="py-3.5 pr-2 pl-4 text-left font-normal text-muted-foreground sm:px-6"
                                    scope="row"
                                >
                                    {label}
                                </th>
                                {PLANS.map((plan) => (
                                    <td
                                        className={cn(
                                            'px-1 py-3.5 font-medium tabular-nums',
                                            column(plan)
                                        )}
                                        key={plan}
                                    >
                                        <Value
                                            value={value(
                                                PLAN_CATALOG[plan],
                                                plan
                                            )}
                                        />
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </Card>
            <p className="mt-3 text-muted-foreground text-sm">
                US dollars, before tax.
            </p>
        </div>
    )
}

function PlanHeader({ interval, plan }: { interval: Interval; plan: Plan }) {
    const offer = PLAN_CATALOG[plan]
    const cents = interval === 'year' ? offer.annualCents : offer.monthlyCents

    return (
        <th
            className={cn(
                'px-1 pt-5 pb-5 align-bottom font-normal sm:pt-8 sm:pb-7',
                column(plan)
            )}
            scope="col"
        >
            <Image
                alt=""
                className="mx-auto mb-3 h-auto w-12 sm:mb-4 sm:w-24"
                height={96}
                src={stickers[plan]}
                width={96}
            />
            <span className="block font-medium text-xs sm:text-lg">
                {offer.name}
            </span>{' '}
            <span className="mt-1 block font-semibold text-xl tabular-nums tracking-tight sm:text-4xl">
                {cents === 0 ? 'Free' : formatPrice(cents)}
            </span>{' '}
            <span className="mt-1 block text-muted-foreground text-xs sm:text-sm">
                {cents === 0 ? 'forever' : `a ${interval}`}
            </span>
        </th>
    )
}

function Value({ value }: { value: string | number | boolean }) {
    if (value === true) {
        return (
            <>
                <CheckIcon
                    aria-hidden
                    className="mx-auto size-5 text-primary"
                />
                <span className="sr-only">Included</span>
            </>
        )
    }
    if (!value) {
        return (
            <>
                <span aria-hidden className="text-muted-foreground">
                    —
                </span>
                <span className="sr-only">Not included</span>
            </>
        )
    }
    return value
}
