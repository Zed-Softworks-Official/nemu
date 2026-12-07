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
    discardLegacyClientTokens,
    getRememberedControllerId,
    openWebRtcLink,
    type PairAgainReason,
    pairOverLocalLink,
    setRememberedControllerId,
    useController,
} from '@nemu/controller'
import { isPairAgainReason } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { Input } from '@nemu/ui/components/input'
import { ArrowLeftIcon } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { cloudBackupApi } from '~/components/backups/backups-page'
import { RestoreHome } from '~/components/backups/restore-home'
import { opensRememberedHome } from '~/components/pairing-gate'
import {
    dashboardBackupKeyStore,
    dashboardKeyStore,
} from '~/lib/access-client-keys'
import { useCloudBackupConvex } from '~/lib/cloud-backup-convex'
import { CONVEX_SITE_URL, localLinkSetupApi } from '~/lib/local-link'

/** The Controller this browser pairs with over a Local link. */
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

/** The Controller a claim link names (`/setup?controller=<Controller ID>`). */
type Claim =
    | { kind: 'none' }
    | { kind: 'invalid' }
    | { kind: 'link'; controllerId: string }

/** The Controllers on this network waiting to be claimed. */
type OnYourNetwork =
    | { kind: 'looking' }
    | { kind: 'listed'; controllers: ControllerOnYourNetwork[] }
    | { kind: 'failed' }

const CONVEX_PAIR_TIMEOUT_MS = 15_000
const CONVEX_PAIR_POLL_MS = 1_000

const UNSUPPORTED_BROWSER_MESSAGE =
    'This browser can’t keep the keys Nemu needs to pair. On iPhone or iPad, use the Nemu app instead. On a computer, use Chrome, Edge or Firefox.'

/**
 * Waits until Nemu cloud lists the Home for this Account. Convex learns of
 * a Membership only from the Controller's signed projection (NEM-135), which
 * the Controller publishes a few seconds after pairing.
 */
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
        'Paired, but Nemu cloud has not confirmed it yet. Check your connection and try Finish pairing again.'
    )
}

/** What each reason to pair again tells the person, for every reason. */
const PAIR_AGAIN_MESSAGES: Record<PairAgainReason, string> = {
    not_paired:
        'This browser’s keys for your Home are gone. Pair it again at home.',
    bearer_token_retired:
        'Nemu now pairs each browser with its own keys. Pair this browser again at home.',
    unknown_access_client:
        'This browser no longer has access to your Home. It may have been removed. Pair it again at home.',
    tombstoned_access_client:
        'This browser was removed from your Home. Pair it again at home.',
    membership_ended:
        'You are no longer a Member of this Home. Ask an Owner for a new Invitation.',
}

/** Why this browser was sent back to pair, from `?pairAgain=`. */
function pairAgainMessage(reason: string | null): string | null {
    if (!reason) return null
    return isPairAgainReason(reason)
        ? PAIR_AGAIN_MESSAGES[reason]
        : 'Pair this browser again at home.'
}

/** What `?controller=` names, if anything. */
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
                <output className="block rounded-sm border border-border/80 bg-muted/30 p-4 text-sm">
                    <span className="block font-medium">
                        Waiting for approval
                    </span>
                    <span className="mt-1 block text-muted-foreground">
                        Approve this browser from another device signed in to{' '}
                        {target.name}, or ask an Owner. This page continues on
                        its own once it is approved. The request expires at{' '}
                        {formatTime(state.expiresAt)}.
                    </span>
                </output>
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

/**
 * The Home's Recovery Key, shown once after a First-Owner claim (ADR-0012).
 * It is never kept here, and the Controller never sends it again.
 */
function RecoveryKeyNotice(props: {
    recoveryKey: string
    onStored: () => void
}) {
    return (
        <div className="space-y-4">
            <div className="space-y-2 rounded-sm border border-border/80 bg-muted/30 p-4 text-sm">
                <p className="font-medium">Your Recovery Key</p>
                <p className="select-all break-all font-mono text-base tracking-wide">
                    {props.recoveryKey}
                </p>
                <p className="text-muted-foreground text-xs leading-relaxed">
                    If you lose every device paired with this Home, this key
                    lets you pair a new one as its Owner from the Home network,
                    and it unlocks your Home's backups. Write it down or print
                    it now: Nemu shows it only this once and can't show it
                    again.
                </p>
                <p className="text-muted-foreground text-xs leading-relaxed">
                    Store it apart from your backups and your devices, so one
                    loss can't take both.
                </p>
            </div>
            <Button className="w-full" onClick={props.onStored} type="button">
                I’ve stored my Recovery Key
            </Button>
        </div>
    )
}

/** A claim link names a Controller by ID only; it has no name until it pairs. */
const NEW_CONTROLLER_NAME = 'your new controller'

function OnYourNetworkList(props: {
    listing: OnYourNetwork
    disabled: boolean
    /** The Account can pair another way, so no claim is nothing to report. */
    hideWhenEmpty: boolean
    onClaim: (target: Target) => void
    /** Restore a Home onto the Controller instead of claiming it. */
    onRestore: (target: Target) => void
    onLookAgain: () => void
}) {
    const { listing } = props
    if (listing.kind === 'looking') {
        return (
            <output className="block text-muted-foreground text-sm">
                Looking for controllers on this network…
            </output>
        )
    }
    const lookAgain = (
        <Button onClick={props.onLookAgain} type="button" variant="outline">
            Look again
        </Button>
    )
    if (listing.kind === 'failed') {
        return (
            <div className="space-y-2 rounded-sm border border-border/80 bg-muted/30 p-4 text-sm">
                <p role="alert">
                    Couldn’t check for controllers on this network. Check your
                    connection and look again.
                </p>
                {lookAgain}
            </div>
        )
    }
    if (listing.controllers.length === 0) {
        if (props.hideWhenEmpty) return null
        return (
            <div className="space-y-2 rounded-sm border border-border/80 bg-muted/30 p-4 text-sm">
                <p className="font-medium">
                    No controller on this network is waiting to be claimed.
                </p>
                <p className="text-muted-foreground text-xs leading-relaxed">
                    Open the claim link the installer printed, on a device on
                    the same network as the controller. If its Claim window has
                    closed, run <code>nemu-core claim open</code> on the
                    controller’s host.
                </p>
                {lookAgain}
            </div>
        )
    }
    return (
        <div className="space-y-2">
            <p className="font-medium text-sm">On your network</p>
            {listing.controllers.map((controller) => (
                <div
                    className="flex items-center justify-between gap-2 rounded-sm border border-border/80 bg-muted/30 p-4 text-sm"
                    key={controller.controllerId}
                >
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
                </div>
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
    // The Homes the Account belongs to. A Member's new browser pairs with
    // one of them, which the Controller holds for approval; it is no claim.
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
    // The remembered Home this browser already holds keys for.
    const [pairedId, setPairedId] = useState<string | null>(null)
    // Pairing needs non-extractable Web Crypto Ed25519 and X25519 keys
    // (ADR-0001); null while the check runs.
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
        // Only keys count: a bearer token from before them is not paired.
        // A paired Home Nemu cloud lists needs no finishing, so this browser
        // came to pair another one.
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
                // A Local link (ADR-0044): opened only once the Controller's
                // answer verifies against `next.controllerId`, and only over a
                // direct route on the Home network.
                openLocalLink: (signal) =>
                    openWebRtcLink({
                        controllerId: next.controllerId,
                        setup,
                        signal,
                    }),
                // Local pairing (ADR-0039): the Controller proves itself with
                // the key its Controller ID derives from, this browser proves
                // its Account with a `nemu-pairing` Clerk token. The Controller
                // decides whether this claims a new Controller, accepts an
                // Invitation or waits for a Member's approval.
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
                // A bearer token from before Access Client keys is dead.
                discardLegacyClientTokens()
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

    /** Restore a Home (NEM-463) onto an unclaimed Controller. */
    function startRestore(next: Target) {
        machine.current?.cancel()
        setError(null)
        setTarget(next)
        setPhase('restore')
    }

    // A Canary Home's Cloud backups are in production Convex (ADR-0045).
    const cloudBackupConvex = useCloudBackupConvex()
    const restoreCloud = useMemo<CloudBackupSource | null>(
        () =>
            cloudBackupConvex
                ? { convex: cloudBackupConvex, api: cloudBackupApi }
                : null,
        [cloudBackupConvex]
    )

    async function finishRestore(homeControllerId: string) {
        // The restored Controller is that Home's, under its Controller ID.
        // This browser opens it if it was paired before the backup;
        // otherwise the Home asks it to pair again.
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
                <Link
                    className="inline-flex items-center gap-1 text-muted-foreground text-sm hover:text-foreground"
                    href="/"
                >
                    <ArrowLeftIcon aria-hidden className="size-4" />
                    Back to {openHomeName}
                </Link>
            ) : null}
            <div className="space-y-2">
                <p className="font-semibold text-primary text-sm tracking-wide">
                    Nemu
                </p>
                <h1 className="font-bold text-3xl tracking-tight">
                    Connect your home
                </h1>
                <p className="text-muted-foreground text-sm">
                    Pair this dashboard with your Nemu controller while you are
                    on your Home network. Signing in is all it takes: a new
                    controller becomes your Home, an invitation is accepted, and
                    an Owner pairs right away. A Member's new browser waits for
                    approval from another of their devices or an Owner.
                </p>
            </div>

            {pairAgain ? (
                <output className="block rounded-sm border border-border/80 bg-muted/30 p-4 text-sm">
                    {pairAgain}
                </output>
            ) : null}

            {browserSupported === false ? (
                <p
                    className="rounded-sm border border-border/80 bg-muted/30 p-4 text-sm"
                    role="alert"
                >
                    {UNSUPPORTED_BROWSER_MESSAGE}
                </p>
            ) : null}

            {browserSupported && phase === 'discover' ? (
                <div className="space-y-4">
                    {claim?.kind === 'invalid' ? (
                        <p
                            className="rounded-sm border border-border/80 bg-muted/30 p-4 text-sm"
                            role="alert"
                        >
                            This claim link doesn’t name a Nemu controller, so
                            it was ignored. Copy the link the installer printed
                            and try again.
                        </p>
                    ) : null}
                    {claim?.kind === 'link' ? (
                        <div className="space-y-2 rounded-sm border border-border/80 bg-muted/30 p-4 text-sm">
                            <p className="font-medium">
                                Claim your new controller
                            </p>
                            <p className="text-muted-foreground text-xs leading-relaxed">
                                Claim the controller the installer named to make
                                it your Home and become its Owner. Stay on the
                                same network as the controller.
                            </p>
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
                                Claim controller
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
                        </div>
                    ) : null}
                    {homesToPair.map((home) => (
                        <div
                            className="space-y-2 rounded-sm border bg-muted/40 p-3 text-sm"
                            key={home.controllerId}
                        >
                            <p className="font-medium">{home.name}</p>
                            <p className="text-muted-foreground text-xs leading-relaxed">
                                Pair this browser at home: join that home&apos;s
                                Wi-Fi network, then pair. An Owner pairs right
                                away; a Member&apos;s new browser waits for
                                approval.
                            </p>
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
                        </div>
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
                        <div
                            className="space-y-2 rounded-sm border bg-muted/40 p-3 text-sm"
                            key={`${invitation.controllerId}/${invitation.invitationId}`}
                        >
                            <p className="font-medium">
                                You&apos;re invited to {invitation.homeName}
                            </p>
                            <p className="text-muted-foreground text-xs leading-relaxed">
                                Accept it at home: join that home&apos;s Wi-Fi
                                network, then join. No code is needed.
                            </p>
                            <Button
                                disabled={!label.trim()}
                                onClick={() =>
                                    startPairing({
                                        controllerId: invitation.controllerId,
                                        name: invitation.homeName,
                                    })
                                }
                                type="button"
                            >
                                Join {invitation.homeName}
                            </Button>
                        </div>
                    ))}
                    <div className="space-y-2">
                        <label
                            className="font-medium text-sm"
                            htmlFor="client-label"
                        >
                            This device label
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
                        <p className="text-destructive text-sm" role="alert">
                            {pairing.message}
                        </p>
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
                            : 'This browser is already paired with this controller. Finish pairing to create the cloud link and open home.'}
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
                            {phase === 'saving'
                                ? 'Finishing…'
                                : 'Finish pairing'}
                        </Button>
                    </div>
                </div>
            ) : null}

            {error ? (
                <p className="text-destructive text-sm" role="alert">
                    {error}
                </p>
            ) : null}
        </div>
    )
}
