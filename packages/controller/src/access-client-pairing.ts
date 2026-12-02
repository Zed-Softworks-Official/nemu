import {
    APPROVAL_DENIED_ERROR_CODE,
    APPROVAL_EXPIRED_ERROR_CODE,
    ApiError,
    CLAIM_WINDOW_CLOSED_ERROR_CODE,
    CONTROLLER_ID_MISMATCH_ERROR_CODE,
    CONTROLLER_UNREGISTERED_ERROR_CODE,
    type IdentifyResponse,
    NOT_A_MEMBER_ERROR_CODE,
    type RegisteredIdentity,
    TOMBSTONED_ACCESS_CLIENT_ERROR_CODE,
    TOO_MANY_PENDING_APPROVALS_ERROR_CODE,
} from '@nemu/protocol'
import {
    type AccessClientKeyStore,
    stageAccessClientKeys,
} from './access-client-keys.ts'
import type { LocalPairingProgress } from './local-pairing.ts'
import {
    INVALID_GRANT_ERROR_CODE,
    SIGNED_OUT_ERROR_CODE,
    WRONG_HOME_ERROR_CODE,
} from './pairing.ts'
import type { LocalLink } from './transports/local-link.ts'

export type PairingHome = {
    controllerId: string
    name: string
}

/**
 * Pairing always runs on the home network (ADR-0020, ADR-0039). Relay never
 * pairs a new Access Client; it only carries approvals.
 */
export type PairingMethod = 'lan'

export type PairingFailureReason =
    /** The Controller has not registered yet: finish install first. */
    | 'controller_unregistered'
    /** The Controller's key does not derive its Controller ID: an impostor. */
    | 'controller_id_mismatch'
    /** The Home has no Members and its Claim window has closed. */
    | 'claim_window_closed'
    /** No Membership, Invitation or claim for this Account. */
    | 'not_a_member'
    /** An approver denied this Access Client. */
    | 'approval_denied'
    /** Nobody approved this Access Client in time. */
    | 'approval_expired'
    /** The Membership already has the most pending approval requests. */
    | 'too_many_pending_approvals'
    /** The LAN Controller that answered is a different Home. */
    | 'wrong_home'
    /** The Home is not on this network; pairing needs it (ADR-0020). */
    | 'not_on_home_network'
    /** The Controller refused these keys: this Access Client was revoked. */
    | 'revoked'
    /** The Controller dropped off the network while pairing. */
    | 'unreachable'
    | 'unknown'

export type AccessClientPairingState =
    | { phase: 'idle' }
    | { phase: 'discovering' }
    /** Checking the Controller's signed start against its Controller ID. */
    /** `baseUrl` is the LAN address, absent on a Local link. */
    | { phase: 'verifyingController'; baseUrl?: string; controllerName: string }
    | { phase: 'pairing'; method: PairingMethod }
    /** Waiting for another Access Client of this Membership, or an Owner. */
    | { phase: 'awaitingApproval'; approvalId: string; expiresAt: string }
    | { phase: 'paired'; controllerId: string; method: PairingMethod }
    | { phase: 'cancelled' }
    | {
          phase: 'failed'
          reason: PairingFailureReason
          message: string
      }

export type AccessClientPairingOptions = {
    home: PairingHome
    /** Where the new Access Client keys and Access grant are kept. */
    keyStore: AccessClientKeyStore
} & (LanPairingOptions | LocalLinkPairingOptions)

/** Pairing over a Local link to `home.controllerId` (ADR-0044). */
export type LocalLinkPairingOptions = {
    /**
     * Opens a Local link to this Home's Controller, or rejects: with
     * `controller_id_mismatch` when its signed answer does not verify.
     */
    openLocalLink: (signal: AbortSignal) => Promise<LocalLink>
    /** How long opening the link may take. Default 10 s. */
    linkTimeoutMs?: number
    /**
     * Run pairing on the link (`pairOverLocalLink` with `controllerId:
     * home.controllerId`, `keyStore: staging` and `progress`). What it saves
     * to `staging` is kept only if pairing is not cancelled.
     */
    pairOnLocalLink: (
        link: LocalLink,
        staging: AccessClientKeyStore,
        progress: LocalPairingProgress
    ) => Promise<void>
}

/** Pairing over the LAN HTTP routes, until NEM-337 removes them. */
export type LanPairingOptions = {
    /** LAN addresses to look for this Home at. */
    lanCandidates: string[]
    identify: (baseUrl: string) => Promise<IdentifyResponse>
    /**
     * Run local pairing (`pairLocally` with `controllerId: home.controllerId`,
     * `keyStore: staging` and `progress`). The same run covers a First-Owner
     * claim, accepting an Invitation and a Member's new Access Client. What
     * it saves to `staging` is kept only if pairing is not cancelled.
     */
    pairOnLan: (
        baseUrl: string,
        staging: AccessClientKeyStore,
        progress: LocalPairingProgress
    ) => Promise<void>
}

export type AccessClientPairing = {
    getState(): AccessClientPairingState
    subscribe(listener: (state: AccessClientPairingState) => void): () => void
    /** Find this Home on LAN and pair with it. */
    start(): Promise<void>
    /** Abandon in-flight work. Late results are discarded, not stored. */
    cancel(): void
    retry(): Promise<void>
}

const MESSAGES: Record<PairingFailureReason, string> = {
    controller_unregistered:
        'This Controller has not finished installing. Finish install first, then try again.',
    controller_id_mismatch:
        'This isn’t your Home’s Controller. Something on this network is pretending to be it, so nothing was sent.',
    claim_window_closed:
        'The Claim window for this Controller has closed. Run `nemu-core claim open` on the Controller’s host, then try again.',
    not_a_member:
        'This account is not a member of this Home. Ask an Owner to invite it, then try again.',
    approval_denied: 'This device was denied.',
    approval_expired:
        'Nobody approved this device within 5 minutes. Try again and approve it from another device.',
    too_many_pending_approvals:
        'This account already has too many devices waiting for approval. Approve or deny them first.',
    wrong_home:
        'The Controller on this network belongs to a different Home. Join the Wi-Fi network of the Home you selected.',
    not_on_home_network:
        'Pair at home: join this Home’s Wi-Fi network and try again. Pairing, and accepting an invitation, need the Home network.',
    revoked:
        'This Home no longer accepts this device. Ask an Owner to approve it again, at home.',
    unreachable:
        'Could not reach this Home on the local network. Check that the Controller is on and try again.',
    unknown: 'Pairing failed. Try again.',
}

/** Error codes that map one to one onto a failure reason. */
const REASONS: Partial<Record<string, PairingFailureReason>> = {
    [CONTROLLER_UNREGISTERED_ERROR_CODE]: 'controller_unregistered',
    [CONTROLLER_ID_MISMATCH_ERROR_CODE]: 'controller_id_mismatch',
    [CLAIM_WINDOW_CLOSED_ERROR_CODE]: 'claim_window_closed',
    [NOT_A_MEMBER_ERROR_CODE]: 'not_a_member',
    [APPROVAL_DENIED_ERROR_CODE]: 'approval_denied',
    [APPROVAL_EXPIRED_ERROR_CODE]: 'approval_expired',
    [TOO_MANY_PENDING_APPROVALS_ERROR_CODE]: 'too_many_pending_approvals',
    [WRONG_HOME_ERROR_CODE]: 'wrong_home',
    [TOMBSTONED_ACCESS_CLIENT_ERROR_CODE]: 'revoked',
}

/**
 * Core's own refusals of a sealed pair request (NEM-163) that name no
 * failure reason. Core's messages describe the refusal for its logs, so the
 * client says what the person can do instead.
 */
const CORE_REFUSAL_MESSAGES: Partial<Record<string, string>> = {
    /** The `nemu-pairing` token did not verify: expired, forged or another Account's. */
    invalid_account_proof: 'Sign in again to pair this device.',
    /** The Controller has no Account verifier, or could not fetch Clerk's keys. */
    account_proof_unavailable:
        'This Controller can’t check your account right now. Make sure it is online, then try again.',
    /** The Access Client's proof over the run did not verify. */
    invalid_pair_proof:
        'This app and the Controller disagree on how to pair. Update both, then try again.',
    /** The sealed request did not open or decode. */
    invalid_pair_request:
        'This app and the Controller disagree on how to pair. Update both, then try again.',
}

function failure(
    reason: PairingFailureReason,
    message = MESSAGES[reason]
): AccessClientPairingState {
    return { phase: 'failed', reason, message }
}

function lanFailure(err: unknown): AccessClientPairingState {
    if (err instanceof ApiError) {
        const reason = REASONS[err.code]
        if (reason) return failure(reason)
        const coreMessage = CORE_REFUSAL_MESSAGES[err.code]
        if (coreMessage) return failure('unknown', coreMessage)
        if (err.code === INVALID_GRANT_ERROR_CODE) {
            return failure(
                'unknown',
                'The Controller answered with an Access grant that does not match this pairing. Try again.'
            )
        }
        if (err.code === 'network_error' || err.code === 'timeout') {
            return failure(
                'unreachable',
                'Lost the connection to the Controller while pairing. Stay on the Home network and try again.'
            )
        }
        if (err.code === SIGNED_OUT_ERROR_CODE) {
            return failure('unknown', err.message)
        }
    }
    return failure('unknown', errorMessage(err))
}

function errorMessage(err: unknown): string {
    return err instanceof Error && err.message ? err.message : MESSAGES.unknown
}

/** Why no Local link opened: an impostor, a Controller still installing, or no route. */
function linkRefusal(err: unknown): PairingFailureReason {
    if (!(err instanceof ApiError)) return 'not_on_home_network'
    if (err.code === CONTROLLER_ID_MISMATCH_ERROR_CODE) {
        return 'controller_id_mismatch'
    }
    if (err.code === CONTROLLER_UNREGISTERED_ERROR_CODE) {
        return 'controller_unregistered'
    }
    return 'not_on_home_network'
}

type Found =
    | { kind: 'found'; baseUrl: string; identity: RegisteredIdentity }
    | { kind: 'wrongHome' }
    | { kind: 'unregistered' }
    | { kind: 'none' }

/**
 * Asks every candidate who it is and picks this Home's Controller by
 * `controllerId`, never by whichever answers first (ADR-0008). Candidates
 * keep their order: the first one that is this Home wins. When only
 * unregistered Controllers answer, one may be this Home still installing.
 */
async function findHome(
    candidates: string[],
    controllerId: string,
    identify: LanPairingOptions['identify']
): Promise<Found> {
    const answers = await Promise.allSettled(
        candidates.map((baseUrl) => identify(baseUrl))
    )
    let answered = false
    let otherHome = false
    for (const [index, answer] of answers.entries()) {
        if (answer.status !== 'fulfilled') continue
        answered = true
        if (!answer.value.registered) continue
        if (answer.value.controllerId === controllerId) {
            return {
                kind: 'found',
                baseUrl: (candidates[index] ?? '').replace(/\/$/, ''),
                identity: answer.value,
            }
        }
        otherHome = true
    }
    if (otherHome) return { kind: 'wrongHome' }
    return answered ? { kind: 'unregistered' } : { kind: 'none' }
}

const NOT_FOUND_REASONS: Record<
    Exclude<Found['kind'], 'found'>,
    PairingFailureReason
> = {
    wrongHome: 'wrong_home',
    unregistered: 'controller_unregistered',
    none: 'not_on_home_network',
}

/**
 * Access Client pairing for one selected Home, as a platform-free state
 * machine: discovering → verifyingController → pairing → awaitingApproval
 * (only for a Member's new Access Client) → paired. Apps drive it from UI;
 * the Controller stays the authority that issues the credential.
 */
export function createAccessClientPairing(
    options: AccessClientPairingOptions
): AccessClientPairing {
    const { home } = options
    const listeners = new Set<(state: AccessClientPairingState) => void>()
    let state: AccessClientPairingState = { phase: 'idle' }
    let attempt = 0
    let abort: AbortController | null = null

    const set = (next: AccessClientPairingState) => {
        state = next
        for (const listener of listeners) listener(next)
    }

    const current = (id: number) => id === attempt

    async function pair(
        id: number,
        run: (
            staging: AccessClientKeyStore,
            progress: LocalPairingProgress
        ) => Promise<void>,
        signal: AbortSignal
    ): Promise<void> {
        const method: PairingMethod = 'lan'
        const staging = stageAccessClientKeys(options.keyStore)
        try {
            await run(staging.store, {
                signal,
                onStep(step) {
                    if (!current(id)) return
                    if (step.step === 'pairing')
                        set({ phase: 'pairing', method })
                    if (step.step === 'awaitingApproval') {
                        set({
                            phase: 'awaitingApproval',
                            approvalId: step.approvalId,
                            expiresAt: step.expiresAt,
                        })
                    }
                },
            })
        } catch (err) {
            if (current(id)) set(lanFailure(err))
            return
        }
        if (!current(id)) return

        if (staging.staged()?.enrollment.controllerId !== home.controllerId) {
            set(failure('wrong_home'))
            return
        }

        try {
            await staging.commit()
        } catch (err) {
            if (current(id)) set(failure('unknown', errorMessage(err)))
            return
        }
        if (!current(id)) return
        set({ phase: 'paired', controllerId: home.controllerId, method })
    }

    async function start(): Promise<void> {
        abort?.abort()
        const id = ++attempt
        const controller = new AbortController()
        abort = controller
        set({ phase: 'discovering' })
        if ('openLocalLink' in options) {
            await startOnLocalLink(id, options, controller.signal)
            return
        }

        let found: Found
        try {
            found = await findHome(
                options.lanCandidates,
                home.controllerId,
                options.identify
            )
        } catch {
            found = { kind: 'none' }
        }
        if (!current(id)) return
        if (found.kind !== 'found') {
            set(failure(NOT_FOUND_REASONS[found.kind]))
            return
        }

        set({
            phase: 'verifyingController',
            baseUrl: found.baseUrl,
            controllerName: found.identity.name,
        })
        const { baseUrl } = found
        await pair(
            id,
            (staging, progress) =>
                options.pairOnLan(baseUrl, staging, progress),
            controller.signal
        )
    }

    async function startOnLocalLink(
        id: number,
        linkOptions: LocalLinkPairingOptions,
        signal: AbortSignal
    ): Promise<void> {
        const opening = AbortSignal.any([
            signal,
            AbortSignal.timeout(linkOptions.linkTimeoutMs ?? 10_000),
        ])
        let link: LocalLink
        try {
            link = await linkOptions.openLocalLink(opening)
        } catch (err) {
            if (!current(id)) return
            set(failure(linkRefusal(err)))
            return
        }
        try {
            if (!current(id)) return
            set({ phase: 'verifyingController', controllerName: home.name })
            await pair(
                id,
                (staging, progress) =>
                    linkOptions.pairOnLocalLink(link, staging, progress),
                signal
            )
        } finally {
            link.close()
        }
    }

    return {
        getState: () => state,
        subscribe(listener) {
            listeners.add(listener)
            listener(state)
            return () => {
                listeners.delete(listener)
            }
        },
        start,
        cancel() {
            if (state.phase === 'paired') return
            attempt += 1
            abort?.abort()
            abort = null
            set({ phase: 'cancelled' })
        },
        async retry() {
            await start()
        },
    }
}
