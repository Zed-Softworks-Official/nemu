'use client'

import { useAuth } from '@clerk/nextjs'
import { api, useConvex, useQuery } from '@nemu/cloud'
import {
    type AccessClientPairingState,
    type CloudBackupSource,
    type ControllerOnYourNetwork,
    claimLinkControllerId,
    controllersOnYourNetwork,
    convexLocalLinkSetup,
    createAccessClientPairing,
    getRememberedControllerId,
    openWebRtcLink,
    type PairAgainReason,
    pairOverLocalLink,
    setRememberedControllerId,
    useController,
} from '@nemu/controller'
import { isPairAgainReason } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from '@nemu/ui/components/card'
import {
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from '@nemu/ui/components/empty'
import { Input } from '@nemu/ui/components/input'
import { Notice } from '@nemu/ui/components/notice'
import { ClockIcon, LoaderCircleIcon, ServerIcon } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { cloudBackupApi } from '~/components/backups/backups-page'
import { RestoreHome } from '~/components/backups/restore-home'
import { BackLink } from '~/components/dashboard/page-header'
import { opensRememberedHome } from '~/components/pairing-gate'
import {
    dashboardBackupKeyStore,
    dashboardKeyStore,
} from '~/lib/access-client-keys'
import { useCloudBackupConvex } from '~/lib/cloud-backup-convex'
import { CONVEX_SITE_URL, localLinkSetupApi } from '~/lib/local-link'

type Target = {
    controllerId: string
    name: string
}

type Phase =
    | 'discover'
    | 'pairing'
    | 'recoveryKey'
    | 'finish'
    | 'saving'
    | 'restore'

type Claim =
    | { kind: 'none' }
    | { kind: 'invalid' }
    | { kind: 'link'; controllerId: string }

type OnYourNetwork =
    | { kind: 'looking' }
    | { kind: 'listed'; controllers: ControllerOnYourNetwork[] }
    | { kind: 'failed' }

const CONVEX_PAIR_TIMEOUT_MS = 15_000
const CONVEX_PAIR_POLL_MS = 1_000

const UNSUPPORTED_BROWSER_MESSAGE =
    'This browser can’t keep the keys Nemu needs to pair. On iPhone or iPad, use the Nemu app instead. On a computer, use Chrome, Edge or Firefox.'

async function waitForHome(
    convex: ReturnType<typeof useConvex>,
    controllerId: string
): Promise<void> {
    const deadline = Date.now() + CONVEX_PAIR_TIMEOUT_MS
    while (Date.now() < deadline) {
        const homes = await convex.query(api.controllers.listMine, {})
        if (homes.some((home) => home.controllerId === controllerId)) return
        await new Promise((resolve) =>
            window.setTimeout(resolve, CONVEX_PAIR_POLL_MS)
        )
    }
    throw new Error(
        'Paired, but Nemu cloud hasn’t confirmed it yet. Check your connection, then try Finish pairing again.'
    )
}

const PAIR_AGAIN_MESSAGES: Record<PairAgainReason, string> = {
    not_paired:
        'This browser’s keys for your Home are gone. Pair it again at home.',
    unknown_access_client:
        'This browser no longer has access to your Home. It may have been removed. Pair it again at home.',
    tombstoned_access_client:
        'This browser was removed from your Home. Pair it again at home.',
    membership_ended:
        'You are no longer a Member of this Home. Ask an Owner for a new Invitation.',
}

function pairAgainMessage(reason: string | null): string | null {
    if (!reason) return null
    return isPairAgainReason(reason)
        ? PAIR_AGAIN_MESSAGES[reason]
        : 'Pair this browser again at home.'
}

function readClaim(params: URLSearchParams): Claim {
    if (!params.has('controller')) return { kind: 'none' }
    const controllerId = claimLinkControllerId(params.toString())
    return controllerId ? { kind: 'link', controllerId } : { kind: 'invalid' }
}

function defaultLabel(): string {
    if (typeof navigator !== 'undefined') {
        return `${navigator.platform || 'Browser'} dashboard`
    }
    return 'Dashboard'
}

function formatTime(iso: string): string {
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return iso
    return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function PairingProgress(props: {
    state: AccessClientPairingState
    target: Target
}) {
    const { state, target } = props
    switch (state.phase) {
        case 'idle':
        case 'discovering':
            return (
                <output className="block text-muted-foreground text-sm">
                    Looking for {target.name} on this network…
                </output>
            )
        case 'verifyingController':
            return (
                <output className="block text-muted-foreground text-sm">
                    Checking {state.controllerName} with Nemu cloud…
                </output>
            )
        case 'pairing':
            return (
                <output className="block text-muted-foreground text-sm">
                    Pairing with {target.name}…
                </output>
            )
        case 'awaitingApproval':
            return (
                <Notice
                    description={`Approve this browser from another phone or browser signed in to ${target.name}, or ask an Owner. This page continues on its own once it is approved. The request expires at ${formatTime(state.expiresAt)}.`}
                    icon={ClockIcon}
                    title="Waiting for approval"
                />
            )
        case 'paired':
            return (
                <output className="block text-muted-foreground text-sm">
                    Paired. Opening your Home…
                </output>
            )
        default:
            return null
    }
}

function RecoveryKeyNotice(props: {
    recoveryKey: string
    onStored: () => void
}) {
    return (
        <div className="space-y-4">
            <Card>
                <CardHeader>
                    <CardTitle>Your Recovery Key</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                    <p className="select-all break-all font-mono text-base">
                        {props.recoveryKey}
                    </p>
                    <p className="text-muted-foreground text-sm leading-relaxed">
                        If you lose every device paired with this Home, this key
                        lets you pair a new one as its Owner from the Home
                        network, and it unlocks your Home’s backups. Write it
                        down or print it now: Nemu shows it only this once and
                        can’t show it again.
                    </p>
                    <p className="text-muted-foreground text-sm leading-relaxed">
                        Store it apart from your backups and your devices, so
                        one loss can’t take both.
                    </p>
                </CardContent>
            </Card>
            <Button className="w-full" onClick={props.onStored} type="button">
                I’ve stored my Recovery Key
            </Button>
        </div>
    )
}

const NEW_CONTROLLER_NAME = 'your new Controller'

function OnYourNetworkList(props: {
    listing: OnYourNetwork
    disabled: boolean
    hideWhenEmpty: boolean
    onClaim: (target: Target) => void
    onRestore: (target: Target) => void
    onLookAgain: () => void
}) {
    const { listing } = props
    if (listing.kind === 'looking') {
        return (
            <output className="block text-muted-foreground text-sm">
                Looking for Controllers on this network…
            </output>
        )
    }
    if (listing.kind === 'failed') {
        return (
            <Notice
                action={
                    <Button
                        onClick={props.onLookAgain}
                        size="sm"
                        type="button"
                        variant="outline"
                    >
                        Try again
                    </Button>
                }
                description="Check your connection, then try again."
                title="Couldn’t check for Controllers on this network"
                tone="destructive"
            />
        )
    }
    if (listing.controllers.length === 0) {
        if (props.hideWhenEmpty) return null
        return (
            <Empty className="border p-6">
                <EmptyHeader>
                    <EmptyMedia variant="icon">
                        <ServerIcon />
                    </EmptyMedia>
                    <EmptyTitle>
                        No Controller on this network is waiting to be claimed
                    </EmptyTitle>
                    <EmptyDescription>
                        Open the claim link the installer printed, on a phone or
                        computer on the same network as the Controller. If its
                        Claim window has closed, unplug the Controller, wait ten
                        seconds, plug it in again, then look again.
                    </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                    <Button
                        onClick={props.onLookAgain}
                        size="sm"
                        type="button"
                        variant="outline"
                    >
                        Look again
                    </Button>
                </EmptyContent>
            </Empty>
        )
    }
    return (
        <div className="space-y-2">
            <p className="font-medium text-sm">On your network</p>
            {listing.controllers.map((controller) => (
                <Card key={controller.controllerId} size="sm">
                    <CardContent className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                            <p className="font-medium">{controller.name}</p>
                            <p className="text-muted-foreground text-xs">
                                Waiting to be claimed
                            </p>
                        </div>
                        <div className="flex shrink-0 gap-2">
                            <Button
                                aria-label={`Restore a Home onto ${controller.name}`}
                                onClick={() => props.onRestore(controller)}
                                type="button"
                                variant="outline"
                            >
                                Restore a Home
                            </Button>
                            <Button
                                aria-label={`Claim ${controller.name}`}
                                disabled={props.disabled}
                                onClick={() => props.onClaim(controller)}
                                type="button"
                            >
                                Claim
                            </Button>
                        </div>
                    </CardContent>
                </Card>
            ))}
        </div>
    )
}

export default function SetupPage() {
    const router = useRouter()
    const { reprobe } = useController()
    const { isSignedIn, getToken } = useAuth()
    const convex = useConvex()
    const invitations = useQuery(
        api.invitations.listMine,
        isSignedIn ? {} : 'skip'
    )
    const homes = useQuery(api.controllers.listMine, isSignedIn ? {} : 'skip')

    const [phase, setPhase] = useState<Phase>('discover')
    const [label, setLabel] = useState(defaultLabel)
    const [claim, setClaim] = useState<Claim | null>(null)
    const [listing, setListing] = useState<OnYourNetwork>({ kind: 'looking' })
    const [target, setTarget] = useState<Target | null>(null)
    const [pairing, setPairing] = useState<AccessClientPairingState>({
        phase: 'idle',
    })
    const [finishId, setFinishId] = useState<string | null>(null)
    const [recoveryKey, setRecoveryKey] = useState<{
        controllerId: string
        key: string
    } | null>(null)
    const [openHomeName, setOpenHomeName] = useState<string | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [pairAgain, setPairAgain] = useState<string | null>(null)
    const [pairedId, setPairedId] = useState<string | null>(null)
    const [browserSupported, setBrowserSupported] = useState<boolean | null>(
        null
    )
    const machine = useRef<ReturnType<typeof createAccessClientPairing> | null>(
        null
    )
    const getTokenRef = useRef(getToken)
    getTokenRef.current = getToken

    useEffect(() => {
        let live = true
        void dashboardKeyStore.supported().then(
            (supported) => {
                if (live) setBrowserSupported(supported)
            },
            () => {
                if (live) setBrowserSupported(false)
            }
        )
        return () => {
            live = false
        }
    }, [])

    useEffect(() => () => machine.current?.cancel(), [])

    const lookOnYourNetwork = useCallback(async () => {
        setListing({ kind: 'looking' })
        try {
            const token = await getTokenRef.current({ template: 'convex' })
            if (!token) throw new Error('Signed out')
            const controllers = await controllersOnYourNetwork({
                siteUrl: CONVEX_SITE_URL,
                token,
            })
            setListing({ kind: 'listed', controllers })
        } catch {
            setListing({ kind: 'failed' })
        }
    }, [])

    useEffect(() => {
        const params = new URLSearchParams(window.location.search)
        setPairAgain(pairAgainMessage(params.get('pairAgain')))
        setClaim(readClaim(params))
        const rememberedId = getRememberedControllerId()
        if (!rememberedId) return
        let live = true
        void (async () => {
            if (!(await dashboardKeyStore.load(rememberedId))) return
            if (live) setPairedId(rememberedId)
            const listedHomes = await convex.query(api.controllers.listMine, {})
            if (!live) return
            const listed = listedHomes.find(
                (home) => home.controllerId === rememberedId
            )
            if (opensRememberedHome(listedHomes)) {
                setOpenHomeName(listed?.name ?? 'your Home')
            }
            if (listed) return
            setFinishId(rememberedId)
            setPhase('finish')
        })().catch(() => {})
        return () => {
            live = false
        }
    }, [convex])

    const looksOnYourNetwork =
        browserSupported === true &&
        isSignedIn === true &&
        claim?.kind === 'none'
    useEffect(() => {
        if (looksOnYourNetwork) void lookOnYourNetwork()
    }, [looksOnYourNetwork, lookOnYourNetwork])

    const finish = useCallback(
        async (controllerId: string) => {
            setPhase('saving')
            setError(null)
            try {
                await waitForHome(convex, controllerId)
                await reprobe()
                router.replace('/')
                router.refresh()
            } catch (err) {
                setFinishId(controllerId)
                setPhase('finish')
                setError(err instanceof Error ? err.message : 'Pairing failed')
            }
        },
        [convex, reprobe, router]
    )

    const startPairing = useCallback(
        (next: Target) => {
            machine.current?.cancel()
            setError(null)
            setTarget(next)
            setPhase('pairing')
            const clientLabel = label.trim() || defaultLabel()
            const setup = convexLocalLinkSetup(convex, localLinkSetupApi)
            const run = createAccessClientPairing({
                home: next,
                keyStore: dashboardKeyStore,
                openLocalLink: (signal) =>
                    openWebRtcLink({
                        controllerId: next.controllerId,
                        setup,
                        signal,
                    }),
                pairOnLocalLink: async (link, staging, progress) => {
                    await pairOverLocalLink(link, {
                        ...progress,
                        controllerId: next.controllerId,
                        clientLabel,
                        getToken: (options) => getTokenRef.current(options),
                        keyStore: staging,
                    })
                },
            })
            machine.current = run
            run.subscribe((state) => {
                if (machine.current !== run) return
                setPairing(state)
                if (state.phase !== 'paired') return
                setRememberedControllerId(state.controllerId)
                if (state.recoveryKey) {
                    setRecoveryKey({
                        controllerId: state.controllerId,
                        key: state.recoveryKey,
                    })
                    setPhase('recoveryKey')
                    return
                }
                void finish(state.controllerId)
            })
            void run.start()
        },
        [convex, finish, label]
    )

    function startRestore(next: Target) {
        machine.current?.cancel()
        setError(null)
        setTarget(next)
        setPhase('restore')
    }

    const cloudBackupConvex = useCloudBackupConvex()
    const restoreCloud = useMemo<CloudBackupSource | null>(
        () =>
            cloudBackupConvex
                ? { convex: cloudBackupConvex, api: cloudBackupApi }
                : null,
        [cloudBackupConvex]
    )

    async function finishRestore(homeControllerId: string) {
        setRememberedControllerId(homeControllerId)
        await reprobe().catch(() => {})
        router.replace('/')
        router.refresh()
    }

    function handleBack() {
        machine.current?.cancel()
        machine.current = null
        setTarget(null)
        setPairing({ phase: 'idle' })
        setPhase('discover')
        setError(null)
    }

    const invitedIds = new Set(
        (invitations ?? []).map((invitation) => invitation.controllerId)
    )
    const homesToPair = (homes ?? []).filter(
        (home) =>
            home.controllerId !== pairedId && !invitedIds.has(home.controllerId)
    )
    const hasOtherWayIn = homesToPair.length > 0 || invitedIds.size > 0

    const pairingFailed = pairing.phase === 'failed'
    const canCancel =
        phase === 'pairing' &&
        pairing.phase !== 'failed' &&
        pairing.phase !== 'paired' &&
        pairing.phase !== 'cancelled'

    return (
        <div className="space-y-6">
            {openHomeName ? (
                <BackLink href="/" label={`Back to ${openHomeName}`} />
            ) : null}
            <div className="space-y-2">
                <h1 className="font-semibold text-2xl tracking-tight">
                    Connect your Home
                </h1>
                <p className="text-muted-foreground text-sm leading-relaxed">
                    Pair this dashboard with your Nemu Controller while you are
                    on your Home network. Signing in is all it takes: a new
                    Controller becomes your Home, an Invitation is accepted, and
                    Owners and Members pair right away.
                </p>
            </div>

            {pairAgain ? (
                <Notice description={pairAgain} tone="warning" />
            ) : null}

            {browserSupported === false ? (
                <Notice
                    description={UNSUPPORTED_BROWSER_MESSAGE}
                    tone="destructive"
                />
            ) : null}

            {browserSupported && phase === 'discover' ? (
                <div className="space-y-4">
                    {claim?.kind === 'invalid' ? (
                        <Notice
                            description="It was ignored. Copy the link the installer printed, then open it again."
                            title="This claim link doesn’t name a Nemu Controller"
                            tone="destructive"
                        />
                    ) : null}
                    {claim?.kind === 'link' ? (
                        <Card size="sm">
                            <CardHeader>
                                <CardTitle>Claim your new Controller</CardTitle>
                                <CardDescription className="leading-relaxed">
                                    Claim the Controller the installer named to
                                    make it your Home and become its Owner. Stay
                                    on the same network as the Controller.
                                </CardDescription>
                            </CardHeader>
                            <CardContent className="space-y-2">
                                <p className="break-all font-mono text-muted-foreground text-xs">
                                    {claim.controllerId}
                                </p>
                                <Button
                                    className="w-full"
                                    disabled={!label.trim()}
                                    onClick={() =>
                                        startPairing({
                                            controllerId: claim.controllerId,
                                            name: NEW_CONTROLLER_NAME,
                                        })
                                    }
                                >
                                    Claim Controller
                                </Button>
                                <Button
                                    className="w-full"
                                    onClick={() =>
                                        startRestore({
                                            controllerId: claim.controllerId,
                                            name: NEW_CONTROLLER_NAME,
                                        })
                                    }
                                    type="button"
                                    variant="outline"
                                >
                                    Restore a Home instead
                                </Button>
                            </CardContent>
                        </Card>
                    ) : null}
                    {homesToPair.map((home) => (
                        <Card key={home.controllerId} size="sm">
                            <CardHeader>
                                <CardTitle>{home.name}</CardTitle>
                                <CardDescription className="leading-relaxed">
                                    Pair this browser at home: join that Home’s
                                    Wi-Fi network, then pair. It pairs right
                                    away.
                                </CardDescription>
                            </CardHeader>
                            <CardContent>
                                <Button
                                    disabled={!label.trim()}
                                    onClick={() =>
                                        startPairing({
                                            controllerId: home.controllerId,
                                            name: home.name,
                                        })
                                    }
                                    type="button"
                                >
                                    Pair with {home.name}
                                </Button>
                            </CardContent>
                        </Card>
                    ))}
                    {claim?.kind === 'none' ? (
                        <OnYourNetworkList
                            disabled={!label.trim()}
                            hideWhenEmpty={hasOtherWayIn}
                            listing={listing}
                            onClaim={startPairing}
                            onLookAgain={() => void lookOnYourNetwork()}
                            onRestore={startRestore}
                        />
                    ) : null}
                    {invitations?.map((invitation) => (
                        <Card
                            key={`${invitation.controllerId}/${invitation.invitationId}`}
                            size="sm"
                        >
                            <CardHeader>
                                <CardTitle>
                                    You’re invited to {invitation.homeName}
                                </CardTitle>
                                <CardDescription className="leading-relaxed">
                                    Accept it at home: join that Home’s Wi-Fi
                                    network, then join. No code is needed.
                                </CardDescription>
                            </CardHeader>
                            <CardContent>
                                <Button
                                    disabled={!label.trim()}
                                    onClick={() =>
                                        startPairing({
                                            controllerId:
                                                invitation.controllerId,
                                            name: invitation.homeName,
                                        })
                                    }
                                    type="button"
                                >
                                    Join {invitation.homeName}
                                </Button>
                            </CardContent>
                        </Card>
                    ))}
                    <div className="space-y-2">
                        <label
                            className="font-medium text-sm"
                            htmlFor="client-label"
                        >
                            Name for this browser
                        </label>
                        <Input
                            id="client-label"
                            onChange={(e) => setLabel(e.target.value)}
                            value={label}
                        />
                    </div>
                </div>
            ) : null}

            {browserSupported && phase === 'restore' && target ? (
                <RestoreHome
                    backupKeyStore={dashboardBackupKeyStore}
                    cloud={restoreCloud}
                    controllerId={target.controllerId}
                    onCancel={handleBack}
                    onRestored={(homeControllerId) =>
                        void finishRestore(homeControllerId)
                    }
                    openLink={(controllerId, signal) =>
                        openWebRtcLink({
                            controllerId,
                            setup: convexLocalLinkSetup(
                                convex,
                                localLinkSetupApi
                            ),
                            signal: signal ?? new AbortController().signal,
                        })
                    }
                />
            ) : null}

            {browserSupported && phase === 'pairing' && target ? (
                <div className="space-y-4">
                    <PairingProgress state={pairing} target={target} />
                    {pairing.phase === 'failed' ? (
                        <Notice
                            description={pairing.message}
                            title="Couldn’t pair this browser"
                            tone="destructive"
                        />
                    ) : null}
                    {pairing.phase === 'cancelled' ? (
                        <output className="block text-muted-foreground text-sm">
                            Pairing was cancelled.
                        </output>
                    ) : null}
                    <div className="flex gap-2">
                        {canCancel ? (
                            <Button
                                onClick={() => machine.current?.cancel()}
                                type="button"
                                variant="outline"
                            >
                                Cancel
                            </Button>
                        ) : (
                            <Button
                                onClick={handleBack}
                                type="button"
                                variant="outline"
                            >
                                Back
                            </Button>
                        )}
                        {pairingFailed || pairing.phase === 'cancelled' ? (
                            <Button
                                className="flex-1"
                                onClick={() => startPairing(target)}
                            >
                                Try again
                            </Button>
                        ) : null}
                    </div>
                </div>
            ) : null}

            {browserSupported && phase === 'recoveryKey' && recoveryKey ? (
                <RecoveryKeyNotice
                    onStored={() => {
                        const { controllerId } = recoveryKey
                        setRecoveryKey(null)
                        void finish(controllerId)
                    }}
                    recoveryKey={recoveryKey.key}
                />
            ) : null}

            {browserSupported && (phase === 'finish' || phase === 'saving') ? (
                <div className="space-y-4">
                    <p className="text-muted-foreground text-sm">
                        {phase === 'saving'
                            ? 'Waiting for Nemu cloud to confirm your Home…'
                            : 'This browser is already paired with this Controller. Finish pairing to connect it to Nemu cloud and open your Home.'}
                    </p>
                    <div className="flex gap-2">
                        <Button
                            disabled={phase === 'saving'}
                            onClick={handleBack}
                            type="button"
                            variant="outline"
                        >
                            Back
                        </Button>
                        <Button
                            className="flex-1"
                            disabled={phase === 'saving' || !finishId}
                            onClick={() => {
                                if (finishId) void finish(finishId)
                            }}
                        >
                            {phase === 'saving' ? (
                                <>
                                    <LoaderCircleIcon
                                        className="animate-spin"
                                        data-icon="inline-start"
                                    />
                                    Finishing…
                                </>
                            ) : (
                                'Finish pairing'
                            )}
                        </Button>
                    </div>
                </div>
            ) : null}

            {error ? (
                <Notice
                    description={error}
                    title="Couldn’t finish pairing"
                    tone="destructive"
                />
            ) : null}
        </div>
    )
}
