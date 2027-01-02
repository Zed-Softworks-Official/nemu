import sparkle from '@nemu/assets/emotes/sparkle.png'
import {
    BACKUP_GRACE_DAYS,
    PLAN_CATALOG,
    TRIAL_DAYS,
    TRIAL_PLAN,
} from '@nemu/protocol/plans'
import { Button } from '@nemu/ui/components/button'
import type { Metadata } from 'next'
import Image from 'next/image'
import Link from 'next/link'
import { Footer } from '~/components/footer'
import { LandingHeading } from '~/components/landing/landing-heading'
import { LandingSection } from '~/components/landing/landing-section'
import { RevealOnMount } from '~/components/landing/motion'
import { Navbar } from '~/components/navbar'
import { Plans } from '~/components/pricing/plans'

const community = PLAN_CATALOG.community.name
const trialPlan = PLAN_CATALOG[TRIAL_PLAN].name

export const metadata: Metadata = {
    title: 'Pricing | Nemu',
    description: `Local control of your Home is free and needs no subscription. ${trialPlan} adds remote access and Cloud backups.`,
}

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
                    <p className="mt-4 max-w-xl text-muted-foreground leading-relaxed">
                        Controlling your Home on your Home network needs no
                        subscription. A paid Plan adds the services we host for
                        you. Every Plan has the same end-to-end encryption.
                    </p>
                    <div className="mt-12">
                        <Plans />
                    </div>
                    <div className="not-typeset mt-8 flex flex-col items-start gap-4 sm:flex-row sm:items-center sm:justify-between sm:gap-8">
                        <p className="max-w-xl text-base text-muted-foreground leading-relaxed">
                            Nemu is in Private alpha, so you can’t subscribe or
                            start a Trial yet. Join the waitlist and we’ll email
                            you when your spot opens.
                        </p>
                        <Button asChild size="xl">
                            <Link href="/#waitlist">Join the waitlist</Link>
                        </Button>
                    </div>
                </RevealOnMount>
                <FreeForever />
                <Trial />
                <Canceling />
            </main>
            <Footer />
        </section>
    )
}

const freeForever = [
    {
        title: 'Control at home',
        body: 'Your phone or browser talks to the Controller directly, and keeps working when the internet is down.',
    },
    {
        title: 'Devices, Rooms, and Automations',
        body: 'Add as many as your Controller can run. Automations run on the Controller too.',
    },
    {
        title: 'History',
        body: 'Your Home’s History stays on your Controller, with no Plan needed to read it.',
    },
    {
        title: 'Your household',
        body: 'Invite the people you live with. Members never need a Plan of their own.',
    },
    {
        title: 'Local backups',
        body: 'Save an encrypted backup of your Home as a file, and restore from it.',
    },
    {
        title: 'Updates',
        body: 'Every Home gets the same Releases, whatever its Plan.',
    },
] as const

function FreeForever() {
    return (
        <LandingSection id="free">
            <LandingHeading first="Free today." second="Free for good." />
            <p className="mt-4 max-w-xl text-muted-foreground leading-relaxed">
                Everything that runs on your Controller is free and stays free.
                A Plan only pays for services that cost us money to host.
            </p>
            <dl className="not-typeset mt-12 grid gap-x-12 gap-y-8 sm:grid-cols-2 lg:grid-cols-3">
                {freeForever.map(({ title, body }) => (
                    <div key={title}>
                        <dt className="font-medium text-base">{title}</dt>
                        <dd className="mt-1 text-base text-muted-foreground leading-relaxed">
                            {body}
                        </dd>
                    </div>
                ))}
            </dl>
        </LandingSection>
    )
}

function Trial() {
    return (
        <LandingSection id="trial">
            <div className="flex flex-col items-start gap-10 lg:flex-row lg:items-center lg:gap-16">
                <Image
                    alt="Nemu with starry eyes, surrounded by sparkles"
                    className="h-auto w-40 shrink-0 lg:w-56"
                    height={320}
                    src={sparkle}
                    width={320}
                />
                <div>
                    <LandingHeading
                        first={`Try it for ${TRIAL_DAYS} days.`}
                        second="No card."
                    />
                    <p className="mt-4 max-w-xl text-muted-foreground leading-relaxed">
                        Each Home gets one {TRIAL_DAYS}-day Trial of {trialPlan}
                        . We don’t ask for a card, so nothing is charged when it
                        ends. If you don’t subscribe, the Home goes back to{' '}
                        {community} and keeps working.
                    </p>
                </div>
            </div>
        </LandingSection>
    )
}

const afterCanceling = [
    {
        title: 'Your Home keeps working',
        body: 'Control on your Home network, Automations, History, and Local backups carry on as before.',
    },
    {
        title: 'Hosted services stop',
        body: 'Remote access, new Cloud backups, and push notifications end when the period you paid for ends.',
    },
    {
        title: `Cloud backups stay for ${BACKUP_GRACE_DAYS} days`,
        body: `You can download the ones you have for ${BACKUP_GRACE_DAYS} days after that. Then we delete them.`,
    },
] as const

function Canceling() {
    return (
        <LandingSection id="canceling">
            <LandingHeading first="Cancel the Plan." second="Keep the Home." />
            <ol className="not-typeset mt-12 grid gap-8 lg:grid-cols-3 lg:gap-12">
                {afterCanceling.map(({ title, body }) => (
                    <li key={title}>
                        <h3 className="font-medium text-base">{title}</h3>
                        <p className="mt-1 text-base text-muted-foreground leading-relaxed">
                            {body}
                        </p>
                    </li>
                ))}
            </ol>
        </LandingSection>
    )
}
