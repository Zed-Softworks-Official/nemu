// A Controller's pairing for tests: local pairing (signed start, sealed pair
// request, Access Client approval) and CPace pairing with the Recovery Key,
// answered as handshakes on a Local link, on the protocol package's crypto
// core. Core answers the same handshakes; the shared wire vectors tie the
// two crypto implementations together.

import type { PairingHandshake } from '@nemu/protocol'
import {
    b64urlDecode,
    b64urlEncode,
    CpaceResponder,
    deriveControllerId,
    ed25519PublicKey,
    ed25519Signer,
    formatRecoveryKey,
    issueGrant,
    openPairRequestKeepingReplyKey,
    openRecoveryToken,
    ownerRecoverySecret,
    type PairingStart,
    sealFirstOwnerRecoveryKey,
    signPairingStart,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'

type Keys = { signingKey: Uint8Array; encryptionKey: Uint8Array }

export type FakePairingControllerOptions = {
    /** Claim this ID instead of the one its key derives. */
    controllerId?: string
    /**
     * The Recovery Key this Controller's CPace runs are keyed by, as the
     * Owner types it. A new random one by default.
     */
    recoveryKey?: string
    /**
     * Whether a paired sealed request is a First-Owner claim, whose reply
     * carries the Recovery Key sealed under the request's reply key.
     */
    firstOwnerClaim?: boolean
    /** Answer pairing with these keys instead of the ones it signs with. */
    advertisedKeys?: Keys
    /**
     * How a sealed pair request resolves: an Access grant (a claim, an
     * Owner's Account, or an Invitation), an approval request (a Member's
     * new Access Client), or an error code such as `not_a_member`.
     */
    pairOutcome?: 'paired' | 'awaitingApproval' | { refuse: string }
}

/** An approval request this Controller holds for a waiting Access Client. */
type FakeApproval = Keys & {
    state: 'pending' | 'approved' | 'denied' | 'expired'
    userId: string
    expiresAt: string
}

class Refusal extends Error {
    readonly code: string
    constructor(code: string) {
        super(code)
        this.code = code
    }
}

function bytes(value: unknown): Uint8Array {
    const decoded = typeof value === 'string' ? b64urlDecode(value) : null
    if (!decoded) throw new Refusal('bad_request')
    return decoded
}

export class FakePairingController {
    readonly controllerId: string
    readonly signingSecret = crypto.getRandomValues(new Uint8Array(32))
    readonly encryptionSecret = crypto.getRandomValues(new Uint8Array(32))
    readonly signingKey: Uint8Array
    readonly encryptionKey: Uint8Array
    /** Every pairing token a sealed pair request or token carried, in order. */
    readonly pairingTokens: string[] = []
    /** Every handshake a Local link carried, in order. */
    readonly handshakes: PairingHandshake[] = []
    pairOutcome: NonNullable<FakePairingControllerOptions['pairOutcome']>
    /** The Recovery Key, as the Owner types it. */
    readonly recoveryKey: string
    firstOwnerClaim: boolean

    private readonly advertised: Keys
    private readonly runs = new Map<
        string,
        {
            sid: Uint8Array
            start: PairingStart
            responder?: CpaceResponder
            userId?: string
        }
    >()
    private readonly starts = new Map<string, PairingStart>()
    private readonly approvals = new Map<string, FakeApproval>()

    constructor(options: FakePairingControllerOptions = {}) {
        this.recoveryKey =
            options.recoveryKey ??
            formatRecoveryKey(crypto.getRandomValues(new Uint8Array(20)))
        this.firstOwnerClaim = options.firstOwnerClaim ?? false
        this.pairOutcome = options.pairOutcome ?? 'paired'
        this.signingKey = ed25519PublicKey(this.signingSecret)
        this.controllerId =
            options.controllerId ?? deriveControllerId(this.signingKey)
        this.encryptionKey = x25519PublicKey(this.encryptionSecret)
        this.advertised = options.advertisedKeys ?? {
            signingKey: this.signingKey,
            encryptionKey: this.encryptionKey,
        }
    }

    /** Decides a pending approval request, or lets it expire. */
    decide(approvalId: string, state: 'approved' | 'denied' | 'expired'): void {
        const approval = this.approvals.get(approvalId)
        if (!approval) throw new Error(`no approval ${approvalId}`)
        approval.state = state
    }

    /** IDs of the approval requests still pending, oldest first. */
    pendingApprovals(): string[] {
        return [...this.approvals]
            .filter(([, approval]) => approval.state === 'pending')
            .map(([id]) => id)
    }

    /** Answers a pairing handshake in the shape Core answers it on a link. */
    async handshake(message: PairingHandshake): Promise<unknown> {
        this.handshakes.push(message)
        try {
            return await this.answer(message)
        } catch (err) {
            const code = err instanceof Refusal ? err.code : 'bad_request'
            return {
                type: 'commandResult',
                ok: false,
                error: { code, message: code },
            }
        }
    }

    private async answer(message: PairingHandshake): Promise<unknown> {
        switch (message.type) {
            case 'startPairing':
                return message.secret
                    ? this.startRecovery(message.secret)
                    : this.startLocal()
            case 'pair':
                return this.pair(message.request)
            case 'exchangePairingKeys':
                return this.exchange(message)
            case 'confirmPairing':
                return this.confirm(message.runId, message.tagA)
            case 'getApprovalStatus':
                return this.approvalStatus(message.approvalId)
            default: {
                const _exhaustive: never = message
                return _exhaustive
            }
        }
    }

    private newStart(runId: string, keys: Keys): PairingStart {
        return {
            runId,
            controllerId: this.controllerId,
            nonce: crypto.getRandomValues(new Uint8Array(32)),
            ...keys,
        }
    }

    private async startLocal() {
        const start = this.newStart(crypto.randomUUID(), this.advertised)
        this.starts.set(start.runId, start)
        const signed = await signPairingStart(
            ed25519Signer(this.signingSecret),
            start
        )
        return { ...signed, type: 'signedPairingStart' }
    }

    private async pair(request: { runId: string }) {
        const start = this.starts.get(request.runId)
        if (!start) throw new Refusal('pairing_run_not_found')
        this.starts.delete(start.runId)
        let opened: ReturnType<typeof openPairRequestKeepingReplyKey>['request']
        let replyKey: Uint8Array
        try {
            ;({ request: opened, replyKey } = openPairRequestKeepingReplyKey(
                request,
                start,
                this.encryptionSecret
            ))
        } catch {
            throw new Refusal('invalid_pair_request')
        }
        this.pairingTokens.push(opened.pairingToken)
        // The fake takes the token itself as the Account; Core verifies it
        // with Clerk.
        const userId = opened.pairingToken
        const keys = {
            signingKey: opened.signingKey,
            encryptionKey: opened.encryptionKey,
        }
        const outcome = this.pairOutcome
        if (typeof outcome === 'object') throw new Refusal(outcome.refuse)
        if (outcome === 'paired') {
            const grant = await this.grantFor(keys, userId)
            const recoveryKey = this.firstOwnerClaim
                ? b64urlEncode(
                      sealFirstOwnerRecoveryKey({
                          replyKey,
                          controllerId: this.controllerId,
                          accessClientId: grant.accessClientId,
                          recoveryKey: this.recoveryKey,
                      })
                  )
                : undefined
            return {
                type: 'pairOutcome',
                outcome: 'paired',
                ...grant,
                ...(recoveryKey ? { recoveryKey } : {}),
            }
        }
        const approvalId = crypto.randomUUID()
        const expiresAt = new Date(Date.now() + 300_000).toISOString()
        this.approvals.set(approvalId, {
            state: 'pending',
            ...keys,
            userId,
            expiresAt,
        })
        return {
            type: 'pairOutcome',
            outcome: 'awaitingApproval',
            approvalId,
            expiresAt,
        }
    }

    private async approvalStatus(approvalId: string) {
        const approval = this.approvals.get(approvalId)
        if (!approval) throw new Refusal('approval_not_found')
        const type = 'approvalStatus'
        if (approval.state === 'pending') {
            return { type, state: 'pending', expiresAt: approval.expiresAt }
        }
        if (approval.state !== 'approved') {
            return { type, state: approval.state }
        }
        // The grant is collected once, as Core hands it over once.
        this.approvals.delete(approvalId)
        return {
            type,
            state: 'approved',
            ...(await this.grantFor(approval, approval.userId)),
        }
    }

    private async startRecovery(secret: string) {
        // Recovery Key is the only CPace secret left.
        if (secret !== 'recoveryKey') throw new Refusal('bad_request')
        const runId = crypto.randomUUID()
        const sid = crypto.getRandomValues(new Uint8Array(16))
        // Signed with its own keys; `advertised` stands in only for CPace.
        const start = this.newStart(runId, {
            signingKey: this.signingKey,
            encryptionKey: this.encryptionKey,
        })
        this.runs.set(runId, { sid, start })
        return {
            type: 'recoveryPairingStart',
            runId,
            sid: b64urlEncode(sid),
            controllerId: this.controllerId,
            start: await signPairingStart(
                ed25519Signer(this.signingSecret),
                start
            ),
        }
    }

    private exchange(
        message: Extract<PairingHandshake, { type: 'exchangePairingKeys' }>
    ) {
        const { type: _, runId, ...body } = message
        const run = this.runs.get(runId)
        if (!run) throw new Refusal('pairing_run_not_found')
        // As Core, which takes the Account from the token alone.
        const fields = Object.keys(body).sort().join(',')
        if (fields !== 'adA,clientLabel,sealedToken,ya') {
            throw new Refusal('bad_request')
        }
        let pairingToken: string
        try {
            pairingToken = openRecoveryToken(
                body.sealedToken,
                run.start,
                this.encryptionSecret
            )
        } catch {
            throw new Refusal('invalid_pairing_message')
        }
        this.pairingTokens.push(pairingToken)
        run.responder = new CpaceResponder(
            {
                prs: ownerRecoverySecret(this.recoveryKey),
                controllerId: this.controllerId,
                sid: run.sid,
            },
            this.advertised,
            { ya: bytes(body.ya), adA: bytes(body.adA) }
        )
        // The fake takes the token itself as the Account.
        run.userId = pairingToken
        const { yb, adB, tagB } = run.responder.message
        return {
            type: 'pairingKeys',
            yb: b64urlEncode(yb),
            adB: b64urlEncode(adB),
            tagB: b64urlEncode(tagB),
        }
    }

    private async confirm(runId: string, tagA: string) {
        const run = this.runs.get(runId)
        this.runs.delete(runId)
        if (!run?.responder) throw new Refusal('pairing_run_not_found')
        let keys: Keys
        try {
            keys = run.responder.confirm(bytes(tagA)).accessClientKeys
        } catch {
            throw new Refusal('invalid_recovery_key')
        }
        return {
            type: 'paired',
            ...(await this.grantFor(keys, run.userId ?? '')),
        }
    }

    private async grantFor(keys: Keys, userId: string) {
        const accessClientId = crypto.randomUUID()
        const membershipId = `mem_${userId}`
        const grant = await issueGrant(
            {
                controllerId: this.controllerId,
                accessClientId,
                membershipId,
                signingKey: keys.signingKey,
                encryptionKey: keys.encryptionKey,
                issuedAt: Math.floor(Date.now() / 1000),
            },
            ed25519Signer(this.signingSecret)
        )
        return {
            controllerId: this.controllerId,
            accessClientId,
            membershipId,
            grant,
        }
    }
}
