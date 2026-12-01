// A LAN Controller for transport tests: local pairing (signed start, sealed
// pair request, Access Client approval), CPace pairing with the Recovery
// Key, Access grants and Local sessions over real HTTP, on the protocol
// package's crypto core.
// Core implements the same routes; the shared wire vectors tie the two
// crypto implementations together.

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { PairingHandshake } from '@nemu/protocol'
import {
    b64urlDecode,
    b64urlEncode,
    CpaceResponder,
    deriveControllerId,
    ed25519PublicKey,
    ed25519Signer,
    issueGrant,
    openPairRequest,
    type PairingStart,
    signLanRefusal,
    signPairingStart,
    verifyLocalSessionChallenge,
    x25519PublicKey,
} from '@nemu/protocol/relay-crypto'

type Request = {
    method: string
    path: string
    authorization: string | undefined
    body: Record<string, unknown> | undefined
}

type Reply = { status: number; body?: unknown }

type PairedClient = {
    signingKey: Uint8Array
    encryptionKey: Uint8Array
    userId: string
}

export type FakeLanControllerOptions = {
    /** Claim this ID instead of the one its key derives. */
    controllerId?: string
    /** The Recovery Key this Controller's CPace runs are keyed by. */
    recoveryKey?: string
    /** Answer pairing with these keys instead of the ones it signs with. */
    advertisedKeys?: { signingKey: Uint8Array; encryptionKey: Uint8Array }
    /**
     * How a sealed pair request resolves: an Access grant (a claim, an
     * Owner's Account, or an Invitation), an approval request (a Member's new Access Client), or
     * an error code such as `not_a_member`.
     */
    pairOutcome?: 'paired' | 'awaitingApproval' | { refuse: string }
}

/** An approval request this Controller holds for a waiting Access Client. */
type FakeApproval = {
    state: 'pending' | 'approved' | 'denied' | 'expired'
    signingKey: Uint8Array
    encryptionKey: Uint8Array
    userId: string
    expiresAt: string
}

/**
 * How a Local session's pair-again refusal is signed: as Core does (over
 * the client's nonce), not at all, by another key, or with the signature
 * of the first refusal it sent (a replay).
 */
export type FakeRefusalSigning = 'signed' | 'unsigned' | 'impostor' | 'replayed'

function bytes(value: unknown): Uint8Array {
    const decoded = typeof value === 'string' ? b64urlDecode(value) : null
    if (!decoded) throw new Error('bad base64url')
    return decoded
}

function error(status: number, code: string): Reply {
    return { status, body: { error: { code, message: code } } }
}

export class FakeLanController {
    readonly controllerId: string
    readonly signingSecret = crypto.getRandomValues(new Uint8Array(32))
    readonly encryptionSecret = crypto.getRandomValues(new Uint8Array(32))
    readonly signingKey: Uint8Array
    readonly encryptionKey: Uint8Array
    /** Every request, in order. */
    readonly requests: Request[] = []
    /** Extra routes, tried before the built-in ones. */
    route: (request: Request) => Reply | undefined = () => undefined
    baseUrl = ''

    private readonly recoveryKey: string
    private readonly advertised: {
        signingKey: Uint8Array
        encryptionKey: Uint8Array
    }
    private readonly server: Server
    private readonly runs = new Map<
        string,
        { sid: Uint8Array; responder?: CpaceResponder; userId?: string }
    >()
    private readonly clients = new Map<string, PairedClient>()
    private readonly starts = new Map<string, PairingStart>()
    private readonly approvals = new Map<string, FakeApproval>()
    /** Every pairing token a sealed pair request carried, in order. */
    readonly pairingTokens: string[] = []
    /** Every handshake a Local link carried, in order. */
    readonly handshakes: PairingHandshake[] = []
    pairOutcome: NonNullable<FakeLanControllerOptions['pairOutcome']>
    private readonly challenges = new Set<string>()
    private readonly sessions = new Map<string, string>()
    refusals: FakeRefusalSigning = 'signed'
    private firstRefusalSignature: string | null = null

    constructor(options: FakeLanControllerOptions = {}) {
        this.recoveryKey = options.recoveryKey ?? 'fake-recovery-key'
        this.pairOutcome = options.pairOutcome ?? 'paired'
        this.signingKey = ed25519PublicKey(this.signingSecret)
        this.controllerId =
            options.controllerId ?? deriveControllerId(this.signingKey)
        this.encryptionKey = x25519PublicKey(this.encryptionSecret)
        this.advertised = options.advertisedKeys ?? {
            signingKey: this.signingKey,
            encryptionKey: this.encryptionKey,
        }
        this.server = createServer((req, res) => {
            let raw = ''
            req.on('data', (chunk) => {
                raw += chunk
            })
            req.on('end', async () => {
                const request: Request = {
                    method: req.method ?? '',
                    path: req.url ?? '',
                    authorization: req.headers.authorization,
                    body: raw ? JSON.parse(raw) : undefined,
                }
                this.requests.push(request)
                let reply: Reply
                try {
                    reply = this.route(request) ?? (await this.handle(request))
                } catch {
                    reply = error(400, 'bad_request')
                }
                res.writeHead(reply.status, {
                    'content-type': 'application/json',
                })
                res.end(
                    reply.body === undefined ? '' : JSON.stringify(reply.body)
                )
            })
        })
    }

    async start(): Promise<this> {
        await new Promise<void>((resolve) =>
            this.server.listen(0, '127.0.0.1', resolve)
        )
        this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
        return this
    }

    stop(): void {
        this.server.closeAllConnections()
        this.server.close()
    }

    /** Sees each WebSocket upgrade's URL, then drops the connection. */
    onUpgrade(listener: (url: string) => void): void {
        this.server.on('upgrade', (req, socket) => {
            listener(req.url ?? '')
            socket.destroy()
        })
    }

    private async refusal(
        code: string,
        accessClientId: string,
        clientNonce: unknown
    ): Promise<Reply> {
        const reply = error(401, code)
        if (this.refusals === 'unsigned') return reply
        const signature = b64urlEncode(
            await signLanRefusal(
                ed25519Signer(
                    this.refusals === 'impostor'
                        ? new Uint8Array(32).fill(9)
                        : this.signingSecret
                ),
                {
                    controllerId: this.controllerId,
                    accessClientId,
                    code,
                    clientNonce: bytes(clientNonce),
                }
            )
        )
        this.firstRefusalSignature ??= signature
        const refusalSignature =
            this.refusals === 'replayed'
                ? this.firstRefusalSignature
                : signature
        return {
            status: 401,
            body: {
                error: { code, message: code, details: { refusalSignature } },
            },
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

    private async grantFor(
        keys: { signingKey: Uint8Array; encryptionKey: Uint8Array },
        userId: string
    ) {
        const accessClientId = crypto.randomUUID()
        const membershipId = `mem_${userId}`
        this.clients.set(accessClientId, { ...keys, userId })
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

    private async localPairing(request: Request): Promise<Reply | undefined> {
        const { method, path, body } = request
        if (
            method === 'POST' &&
            path === '/api/pairing/runs' &&
            body?.secret === undefined
        ) {
            const start: PairingStart = {
                runId: crypto.randomUUID(),
                controllerId: this.controllerId,
                nonce: crypto.getRandomValues(new Uint8Array(32)),
                signingKey: this.advertised.signingKey,
                encryptionKey: this.advertised.encryptionKey,
            }
            this.starts.set(start.runId, start)
            return {
                status: 201,
                body: await signPairingStart(
                    ed25519Signer(this.signingSecret),
                    start
                ),
            }
        }
        const pair = path.match(/^\/api\/pairing\/runs\/([^/]+)\/pair$/)
        if (method === 'POST' && pair) {
            const start = this.starts.get(pair[1] ?? '')
            if (!start) return error(404, 'pairing_run_not_found')
            this.starts.delete(start.runId)
            let opened: ReturnType<typeof openPairRequest>
            try {
                opened = openPairRequest(body, start, this.encryptionSecret)
            } catch {
                return error(400, 'invalid_pair_request')
            }
            this.pairingTokens.push(opened.pairingToken)
            // The fake takes the token itself as the Account; Core verifies
            // it with Clerk.
            const userId = opened.pairingToken
            const keys = {
                signingKey: opened.signingKey,
                encryptionKey: opened.encryptionKey,
            }
            const outcome = this.pairOutcome
            if (typeof outcome === 'object') return error(403, outcome.refuse)
            if (outcome === 'paired') {
                return {
                    status: 200,
                    body: {
                        outcome: 'paired',
                        ...(await this.grantFor(keys, userId)),
                    },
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
                status: 202,
                body: { outcome: 'awaitingApproval', approvalId, expiresAt },
            }
        }
        const status = path.match(/^\/api\/pairing\/approvals\/([^/]+)$/)
        if (method === 'GET' && status) {
            const approval = this.approvals.get(status[1] ?? '')
            if (!approval) return error(404, 'approval_not_found')
            if (approval.state === 'pending') {
                return {
                    status: 200,
                    body: { state: 'pending', expiresAt: approval.expiresAt },
                }
            }
            if (approval.state !== 'approved') {
                return { status: 200, body: { state: approval.state } }
            }
            // The grant is collected once, as Core hands it over once.
            this.approvals.delete(status[1] ?? '')
            return {
                status: 200,
                body: {
                    state: 'approved',
                    ...(await this.grantFor(
                        {
                            signingKey: approval.signingKey,
                            encryptionKey: approval.encryptionKey,
                        },
                        approval.userId
                    )),
                },
            }
        }
        return undefined
    }

    /**
     * Answers a pairing handshake from a Local link with the same rules as
     * the HTTP routes, in the shape Core answers it on a link.
     */
    async handshake(message: PairingHandshake): Promise<unknown> {
        this.handshakes.push(message)
        const request = handshakeRequest(message)
        this.requests.push(request)
        const reply = this.route(request) ?? (await this.handle(request))
        if (reply.status >= 400) {
            const body = reply.body as { error: { code: string } }
            return { type: 'commandResult', ok: false, error: body.error }
        }
        const body = reply.body as Record<string, unknown>
        return { ...body, type: handshakeReplyType(message) }
    }

    /** Revokes an Access Client and ends its Local sessions. */
    revoke(accessClientId: string): void {
        this.clients.delete(accessClientId)
        this.expireSessions()
    }

    /** Ends every Local session, as ten minutes passing would. */
    expireSessions(): void {
        this.sessions.clear()
    }

    sessionCount(): number {
        return this.sessions.size
    }

    private async handle(request: Request): Promise<Reply> {
        const { method, path, body } = request
        const local = await this.localPairing(request)
        if (local) return local
        if (method === 'GET' && path === '/api/identify') {
            return {
                status: 200,
                body: {
                    registered: true,
                    controllerId: this.controllerId,
                    name: 'Test Home',
                },
            }
        }
        if (method === 'POST' && path === '/api/pairing/runs') {
            // Recovery Key is the only CPace secret left.
            if (body?.secret !== 'recoveryKey') {
                return error(400, 'bad_request')
            }
            const runId = crypto.randomUUID()
            const sid = crypto.getRandomValues(new Uint8Array(16))
            this.runs.set(runId, { sid })
            return {
                status: 201,
                body: {
                    runId,
                    sid: b64urlEncode(sid),
                    controllerId: this.controllerId,
                },
            }
        }
        const step = path.match(
            /^\/api\/pairing\/runs\/([^/]+)\/(exchange|confirm)$/
        )
        if (method === 'POST' && step && body) {
            const run = this.runs.get(step[1] ?? '')
            if (!run) return error(404, 'pairing_run_not_found')
            if (step[2] === 'exchange') {
                // As Core, which takes the Account from the token alone.
                const fields = Object.keys(body).sort().join(',')
                if (fields !== 'adA,clientLabel,pairingToken,ya') {
                    return error(400, 'bad_request')
                }
                run.responder = new CpaceResponder(
                    {
                        code: this.recoveryKey,
                        controllerId: this.controllerId,
                        sid: run.sid,
                    },
                    this.advertised,
                    { ya: bytes(body.ya), adA: bytes(body.adA) }
                )
                // The fake takes the token itself as the Account.
                run.userId = String(body.pairingToken)
                const { yb, adB, tagB } = run.responder.message
                return {
                    status: 200,
                    body: {
                        yb: b64urlEncode(yb),
                        adB: b64urlEncode(adB),
                        tagB: b64urlEncode(tagB),
                    },
                }
            }
            this.runs.delete(step[1] ?? '')
            if (!run.responder) return error(404, 'pairing_run_not_found')
            let keys: { signingKey: Uint8Array; encryptionKey: Uint8Array }
            try {
                keys = run.responder.confirm(bytes(body.tagA)).accessClientKeys
            } catch {
                return error(401, 'invalid_recovery_key')
            }
            const accessClientId = crypto.randomUUID()
            const membershipId = `mem_${run.userId}`
            this.clients.set(accessClientId, {
                ...keys,
                userId: run.userId ?? '',
            })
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
                status: 200,
                body: {
                    controllerId: this.controllerId,
                    accessClientId,
                    membershipId,
                    grant,
                },
            }
        }
        if (method === 'POST' && path === '/api/local-sessions/challenge') {
            const nonce = b64urlEncode(
                crypto.getRandomValues(new Uint8Array(32))
            )
            this.challenges.add(nonce)
            return { status: 200, body: { nonce } }
        }
        if (method === 'POST' && path === '/api/local-sessions' && body) {
            const nonce = String(body.nonce)
            if (!this.challenges.delete(nonce)) {
                return error(401, 'invalid_challenge')
            }
            const accessClientId = String(body.accessClientId)
            const client = this.clients.get(accessClientId)
            if (!client) {
                return await this.refusal(
                    'unknown_access_client',
                    accessClientId,
                    body.clientNonce
                )
            }
            const valid = verifyLocalSessionChallenge(
                client.signingKey,
                {
                    controllerId: this.controllerId,
                    accessClientId,
                    nonce: bytes(nonce),
                },
                bytes(body.signature)
            )
            if (!valid) return error(401, 'bad_signature')
            const session = b64urlEncode(
                crypto.getRandomValues(new Uint8Array(32))
            )
            this.sessions.set(session, accessClientId)
            return {
                status: 201,
                body: { session, expiresInSeconds: 600 },
            }
        }

        // Everything else needs a Local session.
        const session = request.authorization?.match(/^NemuSession (.+)$/)?.[1]
        const accessClientId = session ? this.sessions.get(session) : undefined
        if (!accessClientId || !this.clients.has(accessClientId)) {
            return error(401, 'local_session_invalid')
        }
        if (method === 'GET' && path === '/api/session') {
            return { status: 200, body: { role: 'owner' } }
        }
        if (method === 'GET' && path === '/api/devices') {
            return { status: 200, body: { devices: [] } }
        }
        return error(404, 'not_found')
    }
}

function handshakeRequest(message: PairingHandshake): Request {
    const post = (path: string, body?: Record<string, unknown>): Request => ({
        method: 'POST',
        path,
        authorization: undefined,
        body,
    })
    const run = (runId: string) =>
        `/api/pairing/runs/${encodeURIComponent(runId)}`
    switch (message.type) {
        case 'startPairing':
            return post(
                '/api/pairing/runs',
                message.secret ? { secret: message.secret } : undefined
            )
        case 'pair':
            return post(`${run(message.request.runId)}/pair`, message.request)
        case 'exchangePairingKeys': {
            const { type: _, runId, ...body } = message
            return post(`${run(runId)}/exchange`, body)
        }
        case 'confirmPairing':
            return post(`${run(message.runId)}/confirm`, {
                tagA: message.tagA,
            })
        case 'getApprovalStatus':
            return {
                method: 'GET',
                path: `/api/pairing/approvals/${encodeURIComponent(message.approvalId)}`,
                authorization: undefined,
                body: undefined,
            }
        default: {
            const _exhaustive: never = message
            return _exhaustive
        }
    }
}

function handshakeReplyType(message: PairingHandshake): string {
    switch (message.type) {
        case 'startPairing':
            return message.secret
                ? 'recoveryPairingStart'
                : 'signedPairingStart'
        case 'pair':
            return 'pairOutcome'
        case 'exchangePairingKeys':
            return 'pairingKeys'
        case 'confirmPairing':
            return 'paired'
        case 'getApprovalStatus':
            return 'approvalStatus'
        default: {
            const _exhaustive: never = message
            return _exhaustive
        }
    }
}
