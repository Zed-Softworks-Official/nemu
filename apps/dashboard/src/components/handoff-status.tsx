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

function failureMessage(
    failed: Exclude<HandoffFailure, 'unpaired'>,
    otherHost: string
): string {
    switch (failed) {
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
                    {failed === 'unpaired'
                        ? 'Pair on your Home network'
                        : 'This dashboard couldn’t be paired'}
                </h1>
                <p className="text-muted-foreground text-sm">
                    {failed === 'unpaired'
                        ? `This browser has no access to this Home here or on ${otherHost}. Pair it once on your Home network.`
                        : failureMessage(failed, otherHost)}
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
