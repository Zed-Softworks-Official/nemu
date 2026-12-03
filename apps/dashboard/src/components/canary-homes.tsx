import { Button } from '@nemu/ui/components/button'
import {
    Item,
    ItemActions,
    ItemContent,
    ItemGroup,
    ItemTitle,
} from '@nemu/ui/components/item'
import Link from 'next/link'

import {
    otherDashboardStayUrl,
    ownHandoffPath,
    sectionPath,
} from '~/lib/channel-handoff'
import { OTHER_DASHBOARD_URL } from '~/lib/dashboard-channel'

export type ListedHome = { controllerId: string; name: string }

/** The line that points the Canary dashboard's Account to its other Homes. */
export function OtherHomesLink(props: { className?: string }) {
    return (
        <p className={props.className}>
            Your other Homes are on{' '}
            <a
                className="font-medium text-foreground underline underline-offset-4"
                href={otherDashboardStayUrl()}
            >
                {new URL(OTHER_DASHBOARD_URL).host}
            </a>
        </p>
    )
}

/**
 * The Account's Canary Homes, each opened through its own handoff page at
 * the section of `path`.
 */
export function CanaryHomeList(props: { homes: ListedHome[]; path: string }) {
    return (
        <ItemGroup className="gap-2">
            {props.homes.map((home) => (
                <Item asChild key={home.controllerId} variant="outline">
                    <Link
                        href={ownHandoffPath(
                            home.controllerId,
                            sectionPath(props.path)
                        )}
                    >
                        <ItemContent>
                            <ItemTitle>{home.name}</ItemTitle>
                        </ItemContent>
                        <ItemActions aria-hidden className="text-sm">
                            Open
                        </ItemActions>
                    </Link>
                </Item>
            ))}
        </ItemGroup>
    )
}

/** Which Canary Home to open, when there is more than one. */
export function ChooseCanaryHome(props: { homes: ListedHome[]; path: string }) {
    return (
        <main className="flex min-h-svh items-center justify-center bg-background p-6">
            <div className="w-full max-w-md space-y-6">
                <div className="space-y-2 text-center">
                    <h1 className="font-bold text-2xl tracking-tight">
                        Choose a Home
                    </h1>
                    <p className="text-muted-foreground text-sm">
                        This dashboard shows only Homes on the Canary Release
                        channel.
                    </p>
                </div>
                <CanaryHomeList homes={props.homes} path={props.path} />
                <OtherHomesLink className="text-center text-muted-foreground text-sm" />
            </div>
        </main>
    )
}

/**
 * A Home the Canary Convex does not list. It links to the same path on the
 * Stable dashboard and never redirects there, so the two can't loop.
 */
export function HomeNotOnCanary(props: { path: string }) {
    const otherHost = new URL(OTHER_DASHBOARD_URL).host
    return (
        <div className="space-y-6 text-center">
            <div className="space-y-2">
                <h1 className="font-bold text-2xl tracking-tight">
                    This Home isn’t on Canary
                </h1>
                <p className="text-muted-foreground text-sm">
                    This dashboard manages only Homes on the Canary Release
                    channel. Open this Home on {otherHost}.
                </p>
            </div>
            <Button asChild>
                <a href={otherDashboardStayUrl(props.path)}>
                    Open on {otherHost}
                </a>
            </Button>
        </div>
    )
}
