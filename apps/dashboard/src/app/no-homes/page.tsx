'use client'

import thisIsFine from '@nemu/assets/emotes/this-is-fine.png'
import { Button } from '@nemu/ui/components/button'
import { RefreshCwIcon } from 'lucide-react'
import Image from 'next/image'
import { useRouter } from 'next/navigation'

import { OtherHomesLink } from '~/components/canary-homes'
import { DASHBOARD_CHANNEL } from '~/lib/dashboard-channel'

export default function NoHomesPage() {
    const router = useRouter()

    return (
        <main className="flex min-h-svh flex-col items-center justify-center bg-background p-6">
            <div className="flex w-full max-w-md flex-col items-center text-center">
                <Image
                    alt="Nemu calmly drinking tea while flames rise behind it"
                    className="mb-8 h-auto w-56"
                    height={280}
                    priority
                    src={thisIsFine}
                    width={280}
                />
                <h1 className="font-semibold text-2xl tracking-tight">
                    Couldn’t find any paired Homes
                </h1>
                <p className="mt-3 text-muted-foreground text-sm leading-relaxed">
                    Nemu couldn’t reach a Controller on your Home network or
                    through the Relay, and couldn’t confirm pairing.
                </p>
                {DASHBOARD_CHANNEL === 'canary' && (
                    <div className="mt-3 space-y-1 text-muted-foreground text-sm">
                        <p>
                            This dashboard shows only Homes on the Canary
                            Release channel.
                        </p>
                        <OtherHomesLink />
                    </div>
                )}
                <div className="mt-8 flex w-full flex-col gap-3 sm:flex-row sm:justify-center">
                    <Button onClick={() => router.replace('/')} type="button">
                        <RefreshCwIcon data-icon="inline-start" />
                        Try again
                    </Button>
                    <Button
                        onClick={() => router.replace('/setup')}
                        type="button"
                        variant="outline"
                    >
                        Set up a Home
                    </Button>
                </div>
            </div>
        </main>
    )
}
