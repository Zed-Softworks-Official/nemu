import {
    BACKUP_GRACE_DAYS,
    PLAN_CATALOG,
    TRIAL_DAYS,
    TRIAL_PLAN,
} from '@nemu/protocol/plans'
import { Button } from '@nemu/ui/components/button'
import type { Metadata } from 'next'
import Link from 'next/link'
import { Footer } from '~/components/footer'
import { LandingHeading } from '~/components/landing/landing-heading'
import { RevealOnMount } from '~/components/landing/motion'
import { Navbar } from '~/components/navbar'
import { Plans } from '~/components/pricing/plans'

const trialPlan = PLAN_CATALOG[TRIAL_PLAN].name

export const metadata: Metadata = {
    title: 'Pricing | Nemu',
    description: `Local control of your Home is free and needs no subscription. A ${trialPlan} Plan adds remote access and Cloud backups.`,
}

const terms = [
    {
        title: `${TRIAL_DAYS} days free`,
        body: `Try the ${trialPlan} Plan once per Home. No card.`,
    },
    {
        title: 'Cancel anytime',
        body: `Your Home keeps working at home. Cloud backups stay for ${BACKUP_GRACE_DAYS} days.`,
    },
    {
        title: 'One Plan per household',
        body: 'Everyone in a covered Home shares it.',
    },
] as const

export default function PricingPage() {
    return (
        <section className="typeset">
            <Navbar />
            <main>
                <RevealOnMount className="mx-auto max-w-6xl px-5 pt-32 pb-24 sm:px-8 lg:pt-40 lg:pb-28">
                    <LandingHeading
                        as="h1"
                        first="Local is free."
                        second="The cloud is optional."
                    />
                    <div className="mt-10">
                        <Plans />
                    </div>
                    <dl className="not-typeset mt-14 grid gap-8 sm:grid-cols-3 sm:gap-10">
                        {terms.map(({ title, body }) => (
                            <div key={title}>
                                <dt className="font-medium text-base">
                                    {title}
                                </dt>
                                <dd className="mt-1 text-base text-muted-foreground leading-relaxed">
                                    {body}
                                </dd>
                            </div>
                        ))}
                    </dl>
                    <div className="not-typeset mt-14 flex flex-wrap items-center gap-x-6 gap-y-3">
                        <Button asChild size="xl">
                            <Link href="/#waitlist">Join the waitlist</Link>
                        </Button>
                        <p className="text-base text-muted-foreground">
                            Plans open after the Private alpha.
                        </p>
                    </div>
                </RevealOnMount>
            </main>
            <Footer />
        </section>
    )
}
