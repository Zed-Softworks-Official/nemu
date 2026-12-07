// A Controller's pairing for tests: local pairing (signed start, sealed pair
// request, Access Client approval) and CPace pairing with the Recovery Key,
// answered as handshakes on a Local link, on the protocol package's crypto
// core. Core answers the same handshakes; the shared wire vectors tie the
// two crypto implementations together.

import type {
    CloudRestoreProgress,
    PairingHandshake,
    RestoreOutcome,
} from '@nemu/protocol'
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
    openRestoreKey,
    ownerRecoverySecret,
    type PairingStart,
    type RestoreKey,
    sealFirstOwnerRecoveryKey,
    signPairingStart,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'
import type { FakeCloud } from './fake-cloud.ts'
import { readBackupHeader } from './home-backups.ts'

type Keys = { signingKey: Uint8Array; encryptionKey: Uint8Array }

export type FakePairingControllerOptions = {
    /** Convex's Cloud backup, for Restore a Home from a Cloud backup. */
    cloud?: FakeCloud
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
     * Owner's or a Member's Account, or an Invitation), an approval request
     * (kept for pairing over the Relay), or an error code such as
     * `not_a_member`.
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
    readonly details?: unknown
    constructor(code: string, details?: unknown) {
        super(code)
        this.code = code
        this.details = details
    }
}

/** A Restore a Home this Controller took, as Core hands it to the Archiver. */
export type FakeHomeRestore = {
    /** The key that came sealed to the run, opened. */
    key: RestoreKey | null
    file: Uint8Array
}

/** How the fake Archiver answers a Restore a Home's last piece. */
export type FakeHomeRestoreAnswer =
    /** Accepts it and says so, then restores the Home. */
    | 'restored'
    /** Accepts it, and Core stops before it answers; the Home is restored. */
    | 'unanswered'
    /** Refuses it before stopping anything, as for a newer Release. */
    | { refuse: string; platformVersion?: string }
    /** Accepts it, then the restore fails and the Controller comes back unclaimed. */
    | { fail: string }
    /**
     * Accepts it, and the restored Home starts, then fails the Archiver's
     * health gate: the unclaimed Controller comes back.
     */
    | { gateFails: string }

function failedRestore(startedAt: number, code: string): RestoreOutcome {
    return {
        state: 'failed',
        startedAt,
        finishedAt: startedAt,
        code,
        message: code,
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

    /** Restore a Home works only while this is open and nobody claimed it. */
    claimWindowOpen = true
    /** The Controller has a Home: after a claim, or a Restore a Home. */
    claimed = false
    /** The most one restore piece may carry. */
    restorePieceBytes = 5
    /** How the last piece of a Restore a Home is answered. */
    homeRestoreAnswer: FakeHomeRestoreAnswer = 'restored'
    /** Restores this Controller took, in order. */
    readonly homeRestores: FakeHomeRestore[] = []
    /** The last restore's outcome, as the Archiver keeps it. */
    homeRestoreOutcome: RestoreOutcome | null = null
    /**
     * The Controller a new link reaches: once a restore restarts Core, the
     * restored Home answers as the backup's Controller.
     */
    answersAs: string
    /**
     * How many outcome reads a restored Home answers `running` for, during
     * the Archiver's health gate.
     */
    healthGateReads = 0
    private gate: {
        reads: number
        startedAt: number
        end: RestoreOutcome
    } | null = null
    private upload: {
        id: string
        key: RestoreKey | null
        received: Uint8Array[]
        bytes: number
    } | null = null
    private restoreRuns = 0
    private readonly cloud: FakeCloud | null
    /** A Cloud backup restore before the Archiver took it. */
    private cloudRestoreProgress: CloudRestoreProgress | null = null

    constructor(options: FakePairingControllerOptions = {}) {
        this.recoveryKey =
            options.recoveryKey ??
            formatRecoveryKey(crypto.getRandomValues(new Uint8Array(20)))
        this.firstOwnerClaim = options.firstOwnerClaim ?? false
        this.cloud = options.cloud ?? null
        this.pairOutcome = options.pairOutcome ?? 'paired'
        this.signingKey = ed25519PublicKey(this.signingSecret)
        this.controllerId =
            options.controllerId ?? deriveControllerId(this.signingKey)
        this.answersAs = this.controllerId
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
            const details = err instanceof Refusal ? err.details : undefined
            return {
                type: 'commandResult',
                ok: false,
                error: { code, message: code, ...(details ? { details } : {}) },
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
            case 'beginHomeRestore':
                return this.beginHomeRestore(
                    message.runId,
                    message.sealedKey,
                    message.previousControllerRetired === true
                )
            case 'uploadHomeRestorePiece':
                return this.uploadHomeRestorePiece(message)
            case 'getHomeRestoreOutcome':
                this.requireUnclaimedOrHomeRestored()
                return {
                    type: 'restoreOutcome',
                    restore: this.readRestoreOutcome(),
                }
            case 'beginHomeCloudRestore':
                return this.beginHomeCloudRestore(message)
            case 'getHomeCloudRestoreProgress':
                this.requireUnclaimedOrHomeRestored()
                return {
                    type: 'cloudRestoreProgress',
                    progress: this.cloudRestoreProgress,
                }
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

    /** A Home a Restore a Home brought tells how it went to anyone. */
    private requireUnclaimedOrHomeRestored() {
        if (this.claimed && this.homeRestoreOutcome === null) {
            throw new Refusal('home_claimed')
        }
    }

    /** The outcome, ending the health gate once its reads are up. */
    private readRestoreOutcome(): RestoreOutcome | null {
        const gate = this.gate
        if (!gate) return this.homeRestoreOutcome
        gate.reads -= 1
        if (gate.reads <= 0) {
            this.gate = null
            this.homeRestoreOutcome = gate.end
            if (gate.end.state === 'failed') {
                this.claimed = false
                this.answersAs = this.controllerId
            }
        }
        return { state: 'running', startedAt: gate.startedAt }
    }

    private beginHomeRestore(
        runId: string,
        sealedKey: Parameters<typeof openRestoreKey>[0] | undefined,
        previousControllerRetired: boolean
    ) {
        const key = this.openRestoreRun(
            runId,
            sealedKey,
            previousControllerRetired
        )
        const id = crypto.randomUUID()
        this.upload = { id, key, received: [], bytes: 0 }
        return {
            type: 'restoreUpload',
            uploadId: id,
            pieceBytes: this.restorePieceBytes,
        }
    }

    /** Core downloads the Cloud backup itself, then hands it over. */
    private beginHomeCloudRestore(
        message: Extract<PairingHandshake, { type: 'beginHomeCloudRestore' }>
    ) {
        const key = this.openRestoreRun(
            message.runId,
            message.sealedKey,
            message.previousControllerRetired === true
        )
        if (!this.cloud) throw new Refusal('cloud_unavailable')
        const download = this.cloud.redeem(
            message.downloadUrl,
            this.controllerId
        )
        if ('code' in download) {
            this.cloudRestoreProgress = {
                state: 'failed',
                code: download.code,
                message: download.code,
            }
        } else {
            this.cloudRestoreProgress = { state: 'downloading', received: 0 }
            setTimeout(() => {
                try {
                    this.finishHomeRestore(
                        key,
                        download.file,
                        download.controllerId
                    )
                } catch (error) {
                    const code = (error as Refusal).code
                    this.cloudRestoreProgress = {
                        state: 'failed',
                        code,
                        message: code,
                    }
                }
            }, 0)
        }
        return {
            type: 'cloudRestoreProgress',
            progress: { state: 'downloading', received: 0 },
        }
    }

    /**
     * The run's start, checked, and the key sealed to it, opened. The
     * backup is always another Controller's, so the Owner must have
     * confirmed that one is retired.
     */
    private openRestoreRun(
        runId: string,
        sealedKey: Parameters<typeof openRestoreKey>[0] | undefined,
        previousControllerRetired: boolean
    ): RestoreKey | null {
        const start = this.starts.get(runId)
        if (!start) throw new Refusal('pairing_run_not_found')
        this.starts.delete(runId)
        if (this.claimed || !this.claimWindowOpen) {
            throw new Refusal('claim_window_closed')
        }
        if (!previousControllerRetired) {
            throw new Refusal('retirement_confirmation_required')
        }
        let key: RestoreKey | null = null
        if (sealedKey) {
            try {
                key = openRestoreKey(sealedKey, start, this.encryptionSecret)
            } catch {
                throw new Refusal('invalid_restore_key')
            }
        }
        return key
    }

    private async uploadHomeRestorePiece(
        message: Extract<PairingHandshake, { type: 'uploadHomeRestorePiece' }>
    ) {
        const upload = this.upload
        if (!upload || upload.id !== message.uploadId) {
            throw new Refusal('restore_upload_not_found')
        }
        const data = bytes(message.data)
        if (data.length > this.restorePieceBytes) {
            throw new Refusal('invalid_restore_piece')
        }
        if (message.offset !== upload.bytes) {
            throw new Refusal('restore_offset_mismatch')
        }
        upload.received.push(data)
        upload.bytes += data.length
        if (!message.last) {
            return {
                type: 'restoreProgress',
                state: 'received',
                received: upload.bytes,
            }
        }
        this.upload = null
        const file = new Uint8Array(upload.bytes)
        let at = 0
        for (const piece of upload.received) {
            file.set(piece, at)
            at += piece.length
        }
        const answer = this.homeRestoreAnswer
        const header = readBackupHeader(file)
        if (!header) throw new Refusal('not_a_backup')
        this.finishHomeRestore(upload.key, file, header.controllerId)
        // Core stops before it answers: the link gives up waiting.
        if (answer === 'unanswered') return await new Promise(() => {})
        return { type: 'restoreProgress', state: 'started' }
    }

    /**
     * The Archiver takes a Home to restore: it records the restore and its
     * outcome, or refuses before anything stops.
     */
    private finishHomeRestore(
        key: RestoreKey | null,
        file: Uint8Array,
        homeControllerId: string
    ) {
        const answer = this.homeRestoreAnswer
        const startedAt = ++this.restoreRuns
        if (typeof answer === 'object' && 'refuse' in answer) {
            const { refuse, platformVersion } = answer
            throw new Refusal(
                refuse,
                platformVersion ? { platformVersion } : undefined
            )
        }
        this.homeRestores.push({ key, file })
        if (typeof answer === 'object' && 'fail' in answer) {
            this.homeRestoreOutcome = failedRestore(startedAt, answer.fail)
            this.cloudRestoreProgress = null
            return
        }
        // Core restarts as the restored Home.
        this.claimed = true
        this.answersAs = homeControllerId
        const restored: RestoreOutcome = {
            state: 'restored',
            startedAt,
            finishedAt: startedAt,
            platformVersion: '0.4.0',
            migrated: false,
        }
        const gateFails = typeof answer === 'object' ? answer.gateFails : null
        const reads = Math.max(this.healthGateReads, gateFails ? 1 : 0)
        if (reads > 0) {
            this.gate = {
                reads,
                startedAt,
                end: gateFails ? failedRestore(startedAt, gateFails) : restored,
            }
            this.homeRestoreOutcome = { state: 'running', startedAt }
        } else {
            this.homeRestoreOutcome = restored
        }
        this.cloudRestoreProgress = null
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
