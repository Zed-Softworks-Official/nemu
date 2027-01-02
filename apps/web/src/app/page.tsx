import dizzy from '@nemu/assets/emotes/dizzy.png'
import notLikeThis from '@nemu/assets/emotes/not-like-this.png'
import noteTake from '@nemu/assets/emotes/note-take.png'
import portrait from '@nemu/assets/emotes/portrait.png'
import sparkle from '@nemu/assets/emotes/sparkle.png'
import star from '@nemu/assets/emotes/star.png'
import thisIsFine from '@nemu/assets/emotes/this-is-fine.png'
import icon from '@nemu/assets/icons/icon.png'
import logoLight from '@nemu/assets/logos/logo-light.png'
import logoType from '@nemu/assets/logos/logo-type.svg'
import { PLAN_CATALOG, PLANS } from '@nemu/protocol/plans'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
} from '@nemu/ui/components/card'
import {
    Blocks,
    Home,
    Lock,
    Radio,
    Router,
    Server,
    ShieldCheck,
    Smartphone,
    Zap,
} from 'lucide-react'
import Image from 'next/image'
import Link from 'next/link'
import { Footer } from '~/components/footer'
import { GitHubIcon } from '~/components/landing/github-icon'
import { LandingHeading } from '~/components/landing/landing-heading'
import { LandingSection } from '~/components/landing/landing-section'
import { RevealOnMount } from '~/components/landing/motion'
import { Navbar } from '~/components/navbar'
import { WaitlistForm } from '~/components/waitlist-form'
import { formatPrice } from '~/lib/format-price'

const githubHref = 'https://github.com/Zed-Softworks-Official/nemu'
const cloudPlan = PLAN_CATALOG.supporter

export default function HomePage() {
    return (
        <section className="typeset">
            <Navbar />
            <main>
                <Hero />
                <Pillars />
                <HowItWorks />
                <Features />
                <Comparison />
                <OpenSource />
                <Pricing />
                <Waitlist />
            </main>
            <Footer />
        </section>
    )
}

function Hero() {
    return (
        <section>
            <RevealOnMount className="mx-auto grid min-h-svh max-w-6xl items-center gap-10 px-5 pt-28 pb-16 sm:px-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:gap-6 lg:pb-24">
                <div className="max-w-xl">
                    <h1 className="max-w-lg font-semibold text-foreground text-xl leading-snug tracking-tight sm:text-2xl">
                        Control everything.
                        <span className="text-primary"> Share nothing.</span>
                    </h1>
                    <div className="mb-6">
                        <Image
                            alt="Nemu"
                            className="hidden dark:block"
                            height={206}
                            loading="eager"
                            src={logoType}
                            width={300}
                        />
                        <Image
                            alt="Nemu"
                            className="aspect-[2372/1626] h-auto w-75 object-cover object-right dark:hidden"
                            height={411}
                            loading="eager"
                            src={logoLight}
                            width={1049}
                        />
                    </div>
                    <p className="text-muted-foreground">
                        A quieter kind of smart home. Open-source control that
                        keeps your Devices, your data, and your everyday life on
                        your Home network.
                    </p>
                    <div className="mt-9 flex flex-wrap items-center gap-3">
                        <Button asChild size={'xl'}>
                            <Link href="#waitlist">Join the waitlist</Link>
                        </Button>
                        <Button asChild size={'xl'} variant="outline">
                            <Link
                                href={githubHref}
                                rel="noopener noreferrer"
                                target="_blank"
                            >
                                <GitHubIcon
                                    className="size-4"
                                    data-icon="inline-start"
                                />
                                View on GitHub
                            </Link>
                        </Button>
                    </div>
                </div>

                <div className="mx-auto w-full max-w-lg lg:max-w-none lg:justify-self-end">
                    <Image
                        alt="Nemu, a sleepy chick in a blue nightcap, waving hello"
                        className="mx-auto h-auto w-[min(100%,28rem)] lg:w-full lg:max-w-xl"
                        height={720}
                        priority
                        src={portrait}
                        width={720}
                    />
                </div>
            </RevealOnMount>
        </section>
    )
}

const pillars = [
    {
        id: 'privacy',
        title: 'Privacy by design',
        body: 'Your Controller keeps Devices, Rooms, Automations, and History. The cloud can coordinate who reaches it, but it never holds a readable copy of your Home.',
        sticker: thisIsFine,
        stickerAlt: 'Nemu calmly drinking tea while flames rise behind it',
    },
    {
        id: 'local',
        title: 'Local-first, cloud if you want it',
        body: `On your Home network, control needs no subscription and keeps working if the internet drops. ${cloudPlan.name} adds remote access through the end-to-end encrypted Relay.`,
        sticker: dizzy,
        stickerAlt: 'Nemu holding its head, with spirals for eyes',
    },
    {
        id: 'open',
        title: 'Open source, inspectable',
        body: 'Read the code, fork it, and run the Controller yourself. Nemu is Apache-2.0, so you can see what runs inside your home.',
        sticker: noteTake,
        stickerAlt: 'Nemu writing in an orange notebook',
    },
] as const

function Pillars() {
    return (
        <LandingSection id="why">
            <LandingHeading first="Smart home." second="Private life." />

            <div className="flex flex-col gap-12 pt-24 lg:flex-row lg:items-stretch lg:gap-0">
                {pillars.map((pillar) => (
                    <div
                        className="flex flex-1 flex-col lg:px-8 last:lg:pr-0 first:lg:pl-0"
                        key={pillar.id}
                    >
                        <Image
                            alt={pillar.stickerAlt}
                            className="mb-5 h-auto w-28 sm:w-32"
                            height={160}
                            src={pillar.sticker}
                            width={160}
                        />
                        <h3
                            className="mt-2 font-heading font-semibold text-2xl text-foreground tracking-tight"
                            id={pillar.id}
                        >
                            {pillar.title}
                        </h3>
                        <p className="mt-4 max-w-sm text-base text-muted-foreground leading-relaxed">
                            {pillar.body}
                        </p>
                    </div>
                ))}
            </div>
        </LandingSection>
    )
}

const steps = [
    {
        id: 'controller',
        number: '01',
        title: 'Run the Controller at home',
        body: 'Install Nemu on a home server or a Raspberry Pi. Each Home has one Controller, and you own the hardware.',
        icon: Home,
    },
    {
        id: 'devices',
        number: '02',
        title: 'Keep Devices on your Home network',
        body: 'Matter and Zigbee connect locally. Lights, locks, and sensors answer on your Home network.',
        icon: Router,
    },
    {
        id: 'apps',
        number: '03',
        title: 'Connect from your apps',
        body: `A phone or browser pairs on the Home network and talks to the Controller directly. To reach it away from home, add ${cloudPlan.name}.`,
        icon: Smartphone,
    },
] as const

function HowItWorks() {
    return (
        <LandingSection id="how-it-works">
            <div className="grid items-center gap-12 lg:grid-cols-2 lg:gap-16">
                <div>
                    <LandingHeading first="Your home." second="Your network." />
                    <p className="mt-4 max-w-md text-muted-foreground leading-relaxed">
                        A Controller on hardware you own. Devices stay on your
                        Home network, and the cloud only coordinates who can
                        reach them.
                    </p>
                </div>

                <Card>
                    <CardContent className="flex flex-col gap-8">
                        {steps.map((step) => (
                            <div className="flex gap-4" key={step.id}>
                                <div className="flex size-9 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                                    <step.icon className="size-4" />
                                </div>
                                <div>
                                    <h3 className="font-medium text-foreground">
                                        <span className="mr-2 text-muted-foreground">
                                            {step.number}
                                        </span>
                                        {step.title}
                                    </h3>
                                    <p className="mt-3 text-muted-foreground leading-relaxed">
                                        {step.body}
                                    </p>
                                </div>
                            </div>
                        ))}
                    </CardContent>
                </Card>
            </div>
        </LandingSection>
    )
}

const features = [
    {
        id: 'lan',
        title: 'Control without the round trip',
        body: 'On your Home network, apps talk to the Controller directly. A switch flips without going through a vendor cloud.',
        icon: Zap,
    },
    {
        id: 'live',
        title: 'Real-time updates',
        body: 'While you are on the Home network, Device state arrives as it changes. Connected apps stay in sync with the Home.',
        icon: Radio,
    },
    {
        id: 'protocols',
        title: 'Matter and Zigbee',
        body: 'Lights, locks, sensors, and plugs join the Controller. Capabilities describe what you can read and change.',
        icon: Blocks,
    },
    {
        id: 'hosted',
        title: 'Self-hosted Controller',
        body: 'One Controller per Home, on hardware you run. It keeps Devices, Rooms, Automations, and History.',
        icon: Server,
    },
    {
        id: 'privacy',
        title: 'Privacy by default',
        body: 'The cloud can coordinate who reaches the Controller. It never holds a readable copy of your Home.',
        icon: ShieldCheck,
    },
    {
        id: 'relay',
        title: 'Relay when you leave',
        body: `With ${cloudPlan.name}, a paired app away from home uses the end-to-end encrypted Relay, then returns to the Home network as soon as it can.`,
        icon: Lock,
    },
] as const

function Features() {
    return (
        <LandingSection id="features">
            <LandingHeading
                first="Everything you need."
                second="Nothing watching."
            />

            <div className="grid gap-x-12 gap-y-10 pt-16 sm:grid-cols-2 lg:grid-cols-3">
                {features.map((feature) => (
                    <div key={feature.id}>
                        <div className="mb-3 flex size-9 items-center justify-center rounded-sm bg-muted text-muted-foreground">
                            <feature.icon className="size-4" />
                        </div>
                        <h3 className="mt-0 font-medium text-foreground text-sm">
                            {feature.title}
                        </h3>
                        <p className="mt-2 text-muted-foreground text-sm leading-relaxed">
                            {feature.body}
                        </p>
                    </div>
                ))}
            </div>
        </LandingSection>
    )
}

const cloudPoints = [
    'Device data routed through vendor servers',
    'Control tied to a company’s terms and availability',
    'A home profile that lives outside your home',
] as const

const nemuPoints = [
    'Control runs on hardware you own',
    'Local control with no subscription',
    'Open code you can inspect, fork, and self-host',
] as const

function Comparison() {
    return (
        <LandingSection id="compare">
            <LandingHeading first="A home." second="Not a data source." />

            <div className="grid gap-4 pt-12 lg:grid-cols-2">
                <Card>
                    <CardHeader>
                        <div className="flex items-start justify-between gap-4">
                            <div>
                                <h3 className="mt-0 font-semibold text-2xl text-foreground tracking-tight">
                                    Typical cloud hub
                                </h3>
                                <p className="mt-1 text-base text-muted-foreground">
                                    Someone else’s server.
                                </p>
                            </div>
                            <Image
                                alt="Nemu holding its head and crying out"
                                className="h-auto w-16 shrink-0 sm:w-20"
                                height={96}
                                src={notLikeThis}
                                width={96}
                            />
                        </div>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-4">
                        {cloudPoints.map((point) => (
                            <p
                                className="text-muted-foreground leading-relaxed"
                                key={point}
                            >
                                {point}
                            </p>
                        ))}
                    </CardContent>
                </Card>

                <Card>
                    <CardHeader>
                        <div className="flex items-start justify-between gap-4">
                            <div>
                                <h3 className="mt-0 font-semibold text-2xl text-foreground tracking-tight">
                                    With Nemu
                                </h3>
                                <p className="mt-1 text-base text-muted-foreground">
                                    Your network. Your Controller.
                                </p>
                            </div>
                            <Image
                                alt="Nemu waving in front of a yellow star"
                                className="h-auto w-16 shrink-0 sm:w-20"
                                height={96}
                                src={star}
                                width={96}
                            />
                        </div>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-4">
                        {nemuPoints.map((point) => (
                            <p
                                className="text-muted-foreground leading-relaxed"
                                key={point}
                            >
                                {point}
                            </p>
                        ))}
                    </CardContent>
                </Card>
            </div>
        </LandingSection>
    )
}

const projectFacts = [
    { label: 'License', value: 'Apache-2.0' },
    { label: 'Built with', value: 'Rust + TypeScript' },
    { label: 'Made by', value: 'Zed Softworks' },
] as const

function OpenSource() {
    return (
        <LandingSection id="open-source">
            <div className="grid items-center gap-12 lg:grid-cols-2 lg:gap-16">
                <div>
                    <LandingHeading
                        first="Open code."
                        second="Nothing hidden."
                    />
                    <p className="mt-4 max-w-md text-muted-foreground leading-relaxed">
                        Nemu is Apache-2.0. Read the code, contribute, or run
                        the Controller yourself.
                    </p>
                    <div className="not-typeset mt-8">
                        <Button asChild variant="outline">
                            <Link
                                href={githubHref}
                                rel="noopener noreferrer"
                                target="_blank"
                            >
                                <GitHubIcon
                                    className="size-4"
                                    data-icon="inline-start"
                                />
                                Explore on GitHub
                            </Link>
                        </Button>
                    </div>
                </div>

                <Card>
                    <CardHeader>
                        <div className="flex items-center gap-3">
                            <Image
                                alt=""
                                className="size-10"
                                height={40}
                                src={icon}
                                width={40}
                            />
                            <p className="text-muted-foreground text-sm">
                                Zed-Softworks-Official / nemu
                            </p>
                        </div>
                        <CardDescription className="pt-2 text-base text-foreground">
                            A local-first Controller for a home that stays
                            yours.
                        </CardDescription>
                    </CardHeader>
                    <CardContent>
                        <dl className="grid gap-4">
                            {projectFacts.map((fact) => (
                                <div
                                    className="grid grid-cols-[7rem_1fr] items-baseline gap-4"
                                    key={fact.label}
                                >
                                    <dt className="font-medium text-muted-foreground text-sm">
                                        {fact.label}
                                    </dt>
                                    <dd className="text-foreground text-sm">
                                        {fact.value}
                                    </dd>
                                </div>
                            ))}
                        </dl>
                    </CardContent>
                </Card>
            </div>
        </LandingSection>
    )
}

function Pricing() {
    return (
        <LandingSection id="pricing">
            <div className="grid items-center gap-12 lg:grid-cols-2 lg:gap-16">
                <div>
                    <LandingHeading
                        first="Local is free."
                        second="The cloud is optional."
                    />
                    <p className="mt-4 max-w-md text-muted-foreground leading-relaxed">
                        Controlling your Home on your Home network needs no
                        subscription. A paid Plan adds the services we host:
                        remote access, Cloud backups, and push notifications for
                        Owners about Controller health. Every Plan has the same
                        end-to-end encryption.
                    </p>
                    <div className="not-typeset mt-8">
                        <Button asChild variant="outline">
                            <Link href="/pricing">See pricing</Link>
                        </Button>
                    </div>
                </div>

                <Card>
                    <CardContent>
                        <dl className="grid gap-4">
                            {PLANS.map((plan) => {
                                const { monthlyCents, name } =
                                    PLAN_CATALOG[plan]
                                return (
                                    <div
                                        className="flex items-baseline justify-between gap-4"
                                        key={plan}
                                    >
                                        <dt className="font-medium text-base text-foreground">
                                            {name}
                                        </dt>
                                        <dd className="text-base text-muted-foreground tabular-nums">
                                            {monthlyCents === 0
                                                ? 'Free'
                                                : `${formatPrice(monthlyCents)} a month`}
                                        </dd>
                                    </div>
                                )
                            })}
                        </dl>
                    </CardContent>
                </Card>
            </div>
        </LandingSection>
    )
}

function Waitlist() {
    return (
        <LandingSection id="waitlist">
            <div className="flex flex-col items-center gap-10 lg:flex-row lg:items-center lg:justify-center lg:gap-16">
                <div className="shrink-0">
                    <Image
                        alt="Nemu with starry eyes, surrounded by sparkles"
                        className="mx-auto h-auto w-48 sm:w-56 lg:w-64"
                        height={320}
                        src={sparkle}
                        width={320}
                    />
                </div>
                <div className="w-full max-w-md text-center lg:text-left">
                    <LandingHeading
                        first="Join the waitlist."
                        second="Get in early."
                    />
                    <p className="mt-4 text-base text-muted-foreground leading-relaxed">
                        Nemu is in Private alpha. Join now and be first in line
                        when a spot opens.
                    </p>
                    <div className="not-typeset mt-8 flex justify-center lg:justify-start">
                        <WaitlistForm />
                    </div>
                </div>
            </div>
        </LandingSection>
    )
}
