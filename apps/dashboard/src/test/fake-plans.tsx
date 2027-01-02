import {
    api,
    ConvexProviderWithClerk,
    type ConvexReactClient,
} from '@nemu/cloud'
import type { HomePlan, PlanOverview } from '@nemu/controller/plans'
import type { ReactNode } from 'react'
import { PlanProvider } from '~/components/plan/plan-provider'
import { CloudBackupConvexProvider } from '~/lib/cloud-backup-convex'
import { useAuth } from './fake-clerk'

const FUNCTION_NAME = Symbol.for('functionName')

const nameOf = (reference: unknown): string =>
    String((reference as Record<symbol, unknown>)[FUNCTION_NAME])

type Call = { name: string; args: unknown }

export const CHECKOUT_URL = 'https://polar.test/checkout'
export const PORTAL_URL = 'https://polar.test/portal'

const PAGES = new Map([
    [nameOf(api.billing.checkout), { url: CHECKOUT_URL }],
    [nameOf(api.billing.portal), { url: PORTAL_URL }],
])

export class FakePlansConvex {
    readonly calls: Call[] = []
    readonly reads: string[] = []
    refusal: Error | null = null
    private held: Promise<void> | null = null
    private readonly results = new Map<string, unknown>()
    private readonly listeners = new Map<string, Set<() => void>>()

    constructor(plans: { overview: PlanOverview; home: HomePlan }) {
        this.results.set(nameOf(api.controllers.listMine), [
            { controllerId: 'lake', name: 'Lake House' },
        ])
        this.show(plans)
    }

    show(plans: { overview?: unknown; home?: unknown }) {
        if ('overview' in plans) this.set(api.plans.overview, plans.overview)
        if ('home' in plans) this.set(api.plans.home, plans.home)
    }

    hold(): () => void {
        let release = () => {}
        this.held = new Promise((resolve) => {
            release = resolve
        })
        return () => {
            this.held = null
            release()
        }
    }

    private set(reference: unknown, result: unknown) {
        const name = nameOf(reference)
        this.results.set(name, result)
        for (const listener of this.listeners.get(name) ?? []) listener()
    }

    watchQuery(reference: unknown) {
        const name = nameOf(reference)
        return {
            onUpdate: (listener: () => void) => {
                const listeners = this.listeners.get(name) ?? new Set()
                this.listeners.set(name, listeners.add(listener))
                this.reads.push(name)
                return () => listeners.delete(listener)
            },
            localQueryResult: () => {
                const result = this.results.get(name)
                if (result instanceof Error) throw result
                return result
            },
            journal: () => undefined,
        }
    }

    private async call(reference: unknown, args: unknown) {
        const name = nameOf(reference)
        this.calls.push({ name, args })
        await this.held
        if (this.refusal) throw this.refusal
        return PAGES.get(name) ?? null
    }

    mutation(reference: unknown, args: unknown) {
        return this.call(reference, args)
    }

    action(reference: unknown, args: unknown) {
        return this.call(reference, args)
    }

    setAuth(_fetchToken: unknown, onChange: (signedIn: boolean) => void) {
        onChange(true)
    }

    clearAuth() {}
}

export function PlansHost({
    convex,
    backups = convex,
    children,
}: {
    convex: FakePlansConvex
    backups?: FakePlansConvex
    children: ReactNode
}) {
    return (
        <CloudBackupConvexProvider
            client={backups as unknown as ConvexReactClient}
            main={convex as unknown as ConvexReactClient}
        >
            <ConvexProviderWithClerk
                client={convex as unknown as ConvexReactClient}
                useAuth={useAuth}
            >
                <PlanProvider>{children}</PlanProvider>
            </ConvexProviderWithClerk>
        </CloudBackupConvexProvider>
    )
}
