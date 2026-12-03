import { Button } from '@nemu/ui/components/button'

import {
    type HandoffFailure,
    otherDashboardStayUrl,
} from '~/lib/channel-handoff'
import { OTHER_DASHBOARD_URL } from '~/lib/dashboard-channel'

/** A step of a Channel handoff still under way. */
export function HandoffProgress(props: { children: React.ReactNode }) {
    return (
        <output className="block text-center text-muted-foreground text-sm">
            {props.children}
        </output>
    )
}

function failureHeading(failed: HandoffFailure): string {
    switch (failed) {
        case 'broken':
            return 'This handoff link is broken'
        case 'unpaired':
            return 'Pair on your Home network'
        case 'refused':
        case 'unreachable':
        case 'expired':
        case 'unsupported':
            return 'This dashboard couldn’t be paired'
    }
}

function failureMessage(failed: HandoffFailure, otherHost: string): string {
    switch (failed) {
        case 'broken':
            return 'Part of the link that pairs this dashboard is missing, so your Home never saw the request.'
        case 'unpaired':
            return `This browser has no access to this Home here or on ${otherHost}. Pair it once on your Home network.`
        case 'refused':
            return `Your Home refused to pair this dashboard through ${otherHost}.`
        case 'unreachable':
            return `${otherHost} couldn’t reach your Home to pair this dashboard.`
        case 'expired':
            return 'Pairing this dashboard took too long, so its keys were discarded.'
        case 'unsupported':
            return 'This browser can’t keep the keys Nemu needs. On iPhone or iPad, use the Nemu app instead. On a computer, use Chrome, Edge or Firefox.'
    }
}

/**
 * Where a Channel handoff that could not pair this dashboard ends: pairing
 * on the Home network, or the other dashboard without a redirect back.
 */
export function HandoffFallback(props: { failed: HandoffFailure }) {
    const { failed } = props
    const otherHost = new URL(OTHER_DASHBOARD_URL).host
    return (
        <div className="space-y-6 text-center">
            <div className="space-y-2">
                <h1 className="font-bold text-2xl tracking-tight">
                    {failureHeading(failed)}
                </h1>
                <p className="text-muted-foreground text-sm">
                    {failureMessage(failed, otherHost)}
                </p>
            </div>
            <div className="flex flex-col gap-3 sm:flex-row sm:justify-center">
                <Button asChild>
                    <a href="/setup">Pair this browser</a>
                </Button>
                <Button asChild variant="outline">
                    <a href={otherDashboardStayUrl()}>Open {otherHost}</a>
                </Button>
            </div>
        </div>
    )
}
