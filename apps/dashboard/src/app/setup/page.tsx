'use client'

import { useAuth } from '@clerk/nextjs'
import { api, useConvex, useQuery } from '@nemu/cloud'
import {
    type AccessClientPairingState,
    buildTlsTrustUrl,
    claimLinkController,
    createAccessClientPairing,
    discardLegacyClientTokens,
    discoverController,
    getRememberedControllerId,
    identifyController,
    isLanControllerOrigin,
    lanDiscoveryCandidates,
    lanUrlsFromHostnames,
    type PairAgainReason,
    pairLocally,
    setRememberedBaseUrl,
    setRememberedControllerId,
    TLS_TRUSTED_MESSAGE,
    useController,
} from '@nemu/controller'
import { isPairAgainReason, type RegisteredIdentity } from '@nemu/protocol'
import { Button } from '@nemu/ui/components/button'
import { Input } from '@nemu/ui/components/input'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { dashboardKeyStore } from '~/lib/access-client-keys'

/** The Controller this browser pairs with, and where to look for it. */
type Target = {
    controllerId: string
    name: string
    lanCandidates: string[]
}

type Phase = 'discover' | 'pairing' | 'finish' | 'saving'

/** What the claim link's Controller said about itself. */
type Claim =
    | { kind: 'none' }
    | { kind: 'invalid' }
    | { kind: 'checking'; baseUrl: string }
    | { kind: 'unreachable'; baseUrl: string }
    /** Not registered with Nemu cloud yet (ADR-0041); checked again soon. */
    | { kind: 'connecting'; baseUrl: string; name: string }
    | { kind: 'ready'; baseUrl: string; identity: RegisteredIdentity }

/** How soon to ask again while the claim link's Controller is connecting. */
const CONNECTING_POLL_MS = 3_000

const CONVEX_PAIR_TIMEOUT_MS = 15_000
const CONVEX_PAIR_POLL_MS = 1_000

/** Keeps the claim link across the TLS trust page, which drops its query. */
const CLAIM_LINK_KEY = 'nemu.setup.claimLink'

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

/** The claim link from `?controller=`, or the one kept across the trust page. */
function readClaimLink(params: URLSearchParams): string | null {
    const fromQuery = params.get('controller')
    try {
        if (fromQuery !== null) {
            sessionStorage.setItem(CLAIM_LINK_KEY, fromQuery)
            return fromQuery
        }
        return params.get('trusted') === '1'
            ? sessionStorage.getItem(CLAIM_LINK_KEY)
            : null
    } catch {
        return fromQuery
    }
}

function isIssuedHostname(url: string): boolean {
    try {
        return new URL(url).hostname.endsWith('.lan.nemu.sh')
    } catch {
        return false
    }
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
                <output className="block rounded-xl border border-border/80 bg-muted/30 p-4 text-sm">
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

export default function SetupPage() {
    const router = useRouter()
    const { reprobe } = useController()
    const { isSignedIn, getToken } = useAuth()
    const convex = useConvex()
    const mine = useQuery(api.controllers.listMine, isSignedIn ? {} : 'skip')
    const invitations = useQuery(
        api.invitations.listMine,
        isSignedIn ? {} : 'skip'
    )
    const issuedUrls = useMemo(
        () => lanUrlsFromHostnames((mine ?? []).map((row) => row.lanHostname)),
        [mine]
    )
    const hasIssuedHostname = issuedUrls.length > 0

    const [phase, setPhase] = useState<Phase>('discover')
    const [manualUrl, setManualUrl] = useState('')
    const [label, setLabel] = useState(defaultLabel)
    const [claim, setClaim] = useState<Claim>({ kind: 'none' })
    const [target, setTarget] = useState<Target | null>(null)
    const [pairing, setPairing] = useState<AccessClientPairingState>({
        phase: 'idle',
    })
    const [finishId, setFinishId] = useState<string | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    const [trustOpened, setTrustOpened] = useState(false)
    const [pairAgain, setPairAgain] = useState<string | null>(null)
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

    const checkClaim = useCallback(
        async (baseUrl: string, { again = false } = {}) => {
            if (!again) setClaim({ kind: 'checking', baseUrl })
            try {
                const identity = await identifyController(baseUrl)
                setClaim(
                    identity.registered
                        ? { kind: 'ready', baseUrl, identity }
                        : { kind: 'connecting', baseUrl, name: identity.name }
                )
            } catch {
                setClaim({ kind: 'unreachable', baseUrl })
            }
        },
        []
    )

    useEffect(() => {
        if (claim.kind !== 'connecting') return
        const timer = window.setTimeout(
            () => void checkClaim(claim.baseUrl, { again: true }),
            CONNECTING_POLL_MS
        )
        return () => window.clearTimeout(timer)
    }, [claim, checkClaim])

    useEffect(() => {
        const params = new URLSearchParams(window.location.search)
        setPairAgain(pairAgainMessage(params.get('pairAgain')))
        const link = readClaimLink(params)
        if (link !== null) {
            const baseUrl = claimLinkController(link)
            if (baseUrl) void checkClaim(baseUrl)
            else setClaim({ kind: 'invalid' })
        }
        // Only keys count: a bearer token from before them is not paired.
        const rememberedId = getRememberedControllerId()
        if (!rememberedId) return
        let live = true
        void dashboardKeyStore
            .load(rememberedId)
            .then((record) => {
                if (!live || !record) return
                setFinishId(rememberedId)
                setPhase('finish')
            })
            .catch(() => {})
        return () => {
            live = false
        }
    }, [checkClaim])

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
            let baseUrl: string | null = null
            const run = createAccessClientPairing({
                home: { controllerId: next.controllerId, name: next.name },
                lanCandidates: next.lanCandidates,
                keyStore: dashboardKeyStore,
                identify: (url) => identifyController(url),
                // Local pairing (ADR-0039): the Controller proves itself
                // against its Convex registration, this browser proves its
                // Account with its Clerk session token. The Controller
                // decides whether this claims a new Controller, accepts an
                // Invitation or waits for a Member's approval.
                pairOnLan: async (url, staging, progress) => {
                    baseUrl = url
                    await pairLocally(url, {
                        ...progress,
                        controllerId: next.controllerId,
                        clientLabel,
                        lookupController: (controllerId) =>
                            convex.query(api.controllers.getByControllerId, {
                                controllerId,
                            }),
                        sessionToken: () =>
                            getTokenRef.current({ template: 'convex' }),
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
                if (baseUrl) setRememberedBaseUrl(baseUrl)
                // A bearer token from before Access Client keys is dead.
                discardLegacyClientTokens()
                void finish(state.controllerId)
            })
            void run.start()
        },
        [convex, finish, label]
    )

    const handleDiscover = useCallback(async () => {
        setBusy(true)
        setError(null)
        try {
            const candidates = lanDiscoveryCandidates([
                ...issuedUrls,
                ...(manualUrl.trim() ? [manualUrl.trim()] : []),
            ])
            const probe = await discoverController(candidates)
            if (!probe) {
                throw new Error(
                    'No controller found on the LAN. Use Trust controller, continue past the browser warning, and you will come back here.'
                )
            }
            const identity = await identifyController(probe.baseUrl)
            if (!identity.registered) {
                throw new Error(
                    `${identity.name} is still connecting to Nemu cloud. Try again in a moment.`
                )
            }
            startPairing({
                controllerId: identity.controllerId,
                name: identity.name,
                lanCandidates: [probe.baseUrl],
            })
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Discovery failed')
        } finally {
            setBusy(false)
        }
    }, [issuedUrls, manualUrl, startPairing])

    function handleTrustController(controllerBase: string) {
        const returnTo = `${window.location.origin}/setup`
        const url = buildTlsTrustUrl(controllerBase, returnTo)
        setTrustOpened(true)
        setError(null)
        const popup = window.open(url, 'nemu-tls-trust', 'width=520,height=640')
        if (!popup) {
            window.location.assign(url)
        }
    }

    const claimUrl =
        claim.kind === 'checking' ||
        claim.kind === 'unreachable' ||
        claim.kind === 'connecting' ||
        claim.kind === 'ready'
            ? claim.baseUrl
            : null

    // Back from the trust page: try again where this browser left off.
    const resume = useRef<() => void>(() => {})
    resume.current = () => {
        if (phase === 'pairing' && target) startPairing(target)
        else if (claimUrl) void checkClaim(claimUrl)
        else void handleDiscover()
    }

    useEffect(() => {
        const params = new URLSearchParams(window.location.search)
        if (params.get('trusted') === '1') {
            router.replace('/setup')
            // A kept claim link is checked again on mount instead.
            if (readClaimLink(params) === null) resume.current()
        }

        function onMessage(event: MessageEvent) {
            if (
                typeof event.data !== 'object' ||
                event.data === null ||
                event.data.type !== TLS_TRUSTED_MESSAGE ||
                !isLanControllerOrigin(event.origin)
            ) {
                return
            }
            resume.current()
        }

        window.addEventListener('message', onMessage)
        return () => window.removeEventListener('message', onMessage)
    }, [router])

    function handleBack() {
        machine.current?.cancel()
        machine.current = null
        setTarget(null)
        setPairing({ phase: 'idle' })
        setPhase('discover')
        setError(null)
    }

    const pairingFailed = pairing.phase === 'failed'
    const canCancel =
        phase === 'pairing' &&
        pairing.phase !== 'failed' &&
        pairing.phase !== 'paired' &&
        pairing.phase !== 'cancelled'
    const trustTarget =
        target?.lanCandidates.find((url) => !isIssuedHostname(url)) ?? null

    return (
        <div className="space-y-6">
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
                <output className="block rounded-xl border border-border/80 bg-muted/30 p-4 text-sm">
                    {pairAgain}
                </output>
            ) : null}

            {browserSupported === false ? (
                <p
                    className="rounded-xl border border-border/80 bg-muted/30 p-4 text-sm"
                    role="alert"
                >
                    {UNSUPPORTED_BROWSER_MESSAGE}
                </p>
            ) : null}

            {browserSupported && phase === 'discover' ? (
                <div className="space-y-4">
                    {claim.kind === 'invalid' ? (
                        <p
                            className="rounded-xl border border-border/80 bg-muted/30 p-4 text-sm"
                            role="alert"
                        >
                            This claim link doesn’t point at a Nemu controller
                            on your network, so it was ignored. Copy the link
                            the installer printed and try again.
                        </p>
                    ) : null}
                    {claim.kind === 'checking' ? (
                        <output className="block rounded-xl border border-border/80 bg-muted/30 p-4 text-sm">
                            Checking the controller at {claim.baseUrl}…
                        </output>
                    ) : null}
                    {claim.kind === 'unreachable' ? (
                        <div className="space-y-2 rounded-xl border border-border/80 bg-muted/30 p-4 text-sm">
                            <p className="font-medium">
                                Can’t reach the controller at {claim.baseUrl}
                            </p>
                            <p className="text-muted-foreground text-xs leading-relaxed">
                                Join the same network as the controller.
                                {isIssuedHostname(claim.baseUrl)
                                    ? ''
                                    : ' If this is the first time, trust its certificate and you will come back here.'}
                            </p>
                            {isIssuedHostname(claim.baseUrl) ? (
                                <Button
                                    onClick={() =>
                                        void checkClaim(claim.baseUrl)
                                    }
                                    type="button"
                                    variant="outline"
                                >
                                    Try again
                                </Button>
                            ) : (
                                <Button
                                    onClick={() =>
                                        handleTrustController(claim.baseUrl)
                                    }
                                    type="button"
                                    variant="outline"
                                >
                                    {trustOpened
                                        ? 'Waiting for browser trust…'
                                        : 'Trust controller'}
                                </Button>
                            )}
                        </div>
                    ) : null}
                    {claim.kind === 'connecting' ? (
                        <div
                            aria-live="polite"
                            className="space-y-2 rounded-xl border border-border/80 bg-muted/30 p-4 text-sm"
                        >
                            <p className="font-medium">{claim.name}</p>
                            <p className="text-muted-foreground text-xs leading-relaxed">
                                This controller is still connecting to Nemu
                                cloud. It can be claimed once it has finished.
                            </p>
                        </div>
                    ) : null}
                    {claim.kind === 'ready' ? (
                        <div className="space-y-2 rounded-xl border border-border/80 bg-muted/30 p-4 text-sm">
                            <p className="font-medium">
                                {claim.identity.claimable
                                    ? `Claim ${claim.identity.name}`
                                    : claim.identity.name}
                            </p>
                            <p className="text-muted-foreground text-xs leading-relaxed">
                                {claim.identity.claimable
                                    ? 'This controller has no Owner yet. Claim it to make it your Home and become its Owner.'
                                    : 'This controller already has an Owner. Pair to join it if you are invited or already a Member.'}
                            </p>
                            <p className="font-mono text-muted-foreground text-xs">
                                {claim.baseUrl}
                            </p>
                            <Button
                                className="w-full"
                                disabled={!label.trim()}
                                onClick={() =>
                                    startPairing({
                                        controllerId:
                                            claim.identity.controllerId,
                                        name: claim.identity.name,
                                        lanCandidates: [claim.baseUrl],
                                    })
                                }
                            >
                                {claim.identity.claimable
                                    ? 'Claim controller'
                                    : 'Pair controller'}
                            </Button>
                        </div>
                    ) : null}
                    {invitations?.map((invitation) => (
                        <div
                            className="space-y-2 rounded-lg border bg-muted/40 p-3 text-sm"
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
                                        lanCandidates: lanDiscoveryCandidates(
                                            lanUrlsFromHostnames([
                                                invitation.lanHostname,
                                            ])
                                        ),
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
                    <div className="space-y-2">
                        <label
                            className="font-medium text-sm"
                            htmlFor="manual-url"
                        >
                            Controller address (optional)
                        </label>
                        <Input
                            id="manual-url"
                            onChange={(e) => setManualUrl(e.target.value)}
                            placeholder="https://192.168.1.50:6368"
                            value={manualUrl}
                        />
                    </div>
                    <div className="flex flex-col gap-2">
                        <Button
                            className="w-full"
                            disabled={busy || !label.trim()}
                            onClick={() => void handleDiscover()}
                            variant={
                                claim.kind === 'ready' ? 'outline' : 'default'
                            }
                        >
                            {busy ? 'Searching…' : 'Find controller'}
                        </Button>
                        {hasIssuedHostname ? null : (
                            <Button
                                className="w-full"
                                disabled={busy}
                                onClick={() => handleTrustController(manualUrl)}
                                type="button"
                                variant="outline"
                            >
                                {trustOpened
                                    ? 'Waiting for browser trust…'
                                    : 'Trust controller'}
                            </Button>
                        )}
                    </div>
                    <p className="text-muted-foreground text-xs leading-relaxed">
                        {hasIssuedHostname
                            ? 'Your controller has a trusted Nemu hostname. Find controller will try that address first.'
                            : 'The browser warning has to appear on the controller itself. Continue past it and this page will resume automatically.'}
                    </p>
                </div>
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
                        {pairingFailed &&
                        pairing.reason === 'not_on_home_network' &&
                        trustTarget ? (
                            <Button
                                onClick={() =>
                                    handleTrustController(trustTarget)
                                }
                                type="button"
                                variant="outline"
                            >
                                Trust controller
                            </Button>
                        ) : null}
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
