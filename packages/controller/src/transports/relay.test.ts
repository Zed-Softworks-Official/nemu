import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import { NOT_CONNECTED_ERROR_CODE } from '@nemu/protocol'
import {
    ed25519PublicKey,
    type SealedRequest,
    type SealedResponse,
} from '@nemu/protocol/relay-crypto'
import { ControllerConnection } from '../connection.ts'
import { createMemoryRelayCounter } from '../relay-counter.ts'
import {
    FAKE_ACCESS_CLIENT_ID,
    FAKE_HOME_ID,
    FAKE_RELAY_API,
    type FakeAnswer,
    FakeRelayMailbox,
    type FakeRelayMailboxOptions,
} from './fake-relay-mailbox.ts'
import { RelayTransport } from './relay.ts'

type Setup = FakeRelayMailboxOptions & {
    commandTimeoutMs?: number
    membershipRefreshMs?: number
    enrollment?: { identityEpoch?: number; grant?: string }
    pair?: boolean
    counterStart?: number
    connectTimeoutMs?: number
    controllerProbeTimeoutMs?: number
}

async function relayWith(setup: Setup = {}) {
    const mailbox = new FakeRelayMailbox(setup)
    if (setup.pair ?? true) await mailbox.pair(setup.enrollment)
    const relay = new RelayTransport({
        convex: mailbox.convex,
        api: FAKE_RELAY_API,
        controllerId: FAKE_HOME_ID,
        keyStore: mailbox.keyStore,
        counter: createMemoryRelayCounter(setup.counterStart ?? 0),
        pollIntervalMs: 1,
        commandTimeoutMs: setup.commandTimeoutMs ?? 2_000,
        connectTimeoutMs: setup.connectTimeoutMs ?? 2_000,
        controllerProbeTimeoutMs: setup.controllerProbeTimeoutMs ?? 2_000,
        ...(setup.membershipRefreshMs === undefined
            ? {}
            : { membershipRefreshMs: setup.membershipRefreshMs }),
    })
    return { mailbox, relay }
}

async function withRelay(
    setup: Setup,
    body: (ctx: Awaited<ReturnType<typeof relayWith>>) => Promise<void>
) {
    const ctx = await relayWith(setup)
    await ctx.relay.connect()
    try {
        await body(ctx)
    } finally {
        ctx.relay.disconnect()
    }
}

function actions(mailbox: FakeRelayMailbox) {
    return mailbox.opened.filter((m) => m.type !== 'watchCapabilityChanges')
}

const answering =
    (reply: unknown): FakeAnswer =>
    (message) =>
        message.type === 'watchCapabilityChanges'
            ? { type: 'capabilityWatchAck' }
            : reply

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(condition: () => boolean, timeoutMs = 1_000) {
    const started = Date.now()
    while (!condition()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error('condition not met in time')
        }
        await tick(1)
    }
}

const rooms = [{ id: 'living', name: 'Living Room', sortOrder: 1 }]

describe('RelayTransport seals every request', () => {
    it('sends Convex only the clear header and opaque bytes', async () => {
        await withRelay(
            {
                answer: (message) =>
                    message.type === 'createRoom'
                        ? { type: 'room', room: { id: 'den', name: 'Den' } }
                        : answering({ type: 'rooms', rooms })(
                              message,
                              {} as never
                          ),
            },
            async ({ mailbox, relay }) => {
                assert.deepEqual(await relay.getRooms(), rooms)
                await relay.createRoom({ name: 'Secret Den' })
                const wire = JSON.stringify(mailbox.wire)
                for (const secret of ['getRooms', 'createRoom', 'Secret Den']) {
                    assert.equal(wire.includes(secret), false, secret)
                }
                for (const sealed of mailbox.wire) {
                    assert.deepEqual(Object.keys(sealed).sort(), [
                        'ciphertext',
                        'enc',
                        'header',
                        'signature',
                    ])
                    assert.equal(sealed.header.controllerId, FAKE_HOME_ID)
                    assert.equal(
                        sealed.header.accessClientId,
                        FAKE_ACCESS_CLIENT_ID
                    )
                    assert.equal(sealed.header.identityEpoch, 1)
                }
            }
        )
    })

    it('never puts a bearer token in an envelope', async () => {
        await withRelay(
            { answer: answering({ type: 'rooms', rooms }) },
            async ({ mailbox, relay }) => {
                await relay.getRooms()
                for (const message of mailbox.opened) {
                    assert.equal('clientToken' in message, false)
                }
                assert.equal(
                    JSON.stringify(mailbox.opened).includes('client'),
                    false
                )
            }
        )
    })

    it('gives every request a new counter and an expiry', async () => {
        await withRelay(
            {
                answer: answering({ type: 'rooms', rooms }),
                commandTimeoutMs: 5_000,
            },
            async ({ mailbox, relay }) => {
                const connectedAt = mailbox.wire.length
                const before = Date.now()
                await relay.getRooms()
                await relay.getRooms()
                const counters = mailbox.wire.map((s) => s.header.counter)
                assert.equal(new Set(counters).size, counters.length)
                assert.deepEqual(
                    [...counters].sort((a, b) => a - b),
                    counters.map((_, i) => i + 1)
                )
                for (const { header } of mailbox.wire.slice(connectedAt)) {
                    assert.ok(header.expiresAt >= before + 5_000)
                    assert.ok(header.expiresAt <= Date.now() + 5_000)
                }
            }
        )
    })

    it('refuses to connect without keys for this Home', async () => {
        const { mailbox, relay } = await relayWith({ pair: false })
        await assert.rejects(relay.connect(), { code: 'not_paired' })
        await assert.rejects(relay.getRooms(), { code: 'not_paired' })
        assert.deepEqual(mailbox.wire, [])
    })
})

describe('RelayTransport checks every reply against the pinned key', () => {
    it('ignores a reply signed by anyone but the paired Controller', async () => {
        await withRelay(
            {
                answer: answering({ type: 'rooms', rooms }),
                commandTimeoutMs: 150,
            },
            async ({ mailbox, relay }) => {
                mailbox.impostor = true
                await assert.rejects(relay.getRooms(), /timed out/)
                await until(() => mailbox.stored.length === 0)
            }
        )
    })

    it('ignores a reply Convex altered', async () => {
        await withRelay(
            {
                answer: answering({ type: 'rooms', rooms }),
                commandTimeoutMs: 150,
            },
            async ({ mailbox, relay }) => {
                mailbox.tamper = (sealed) => ({
                    ...sealed,
                    ciphertext: `${sealed.ciphertext.startsWith('A') ? 'B' : 'A'}${sealed.ciphertext.slice(1)}`,
                })
                await assert.rejects(relay.getRooms(), /timed out/)
            }
        )
    })

    it('takes the genuine reply when a forged one sits beside it', async () => {
        await withRelay(
            {
                answer: (message) =>
                    message.type === 'watchCapabilityChanges'
                        ? { type: 'capabilityWatchAck' }
                        : undefined,
            },
            async ({ mailbox, relay }) => {
                const result = relay.getRooms()
                await until(() => mailbox.pendingRequestIds().length > 0)
                const requestId = mailbox.pendingRequestIds()[0] ?? ''
                const forged = mailbox.forge(requestId)
                await tick(20)
                const genuine = await mailbox.respond(requestId, {
                    type: 'rooms',
                    rooms,
                })
                assert.deepEqual(await result, rooms)
                await until(() => mailbox.stored.length === 0)
                assert.ok(mailbox.acks.flat().includes(forged))
                assert.ok(mailbox.acks.flat().includes(genuine))
            }
        )
    })
})

async function connectionOver(
    mailbox: FakeRelayMailbox,
    relay: RelayTransport
): Promise<ControllerConnection> {
    const connection = new ControllerConnection({
        reprobeIntervalMs: 60_000,
        controllerId: FAKE_HOME_ID,
        accessClientKeyStore: mailbox.keyStore,
        connectors: {
            createRelayTransport: () => relay,
        },
    })
    await connection.start()
    assert.equal(connection.getStatus().mode, 'relay')
    return connection
}

describe('RelayTransport keeps its keys whatever Convex does to a request', () => {
    const flipLast = (text: string) =>
        `${text.slice(0, -2)}${text.at(-2) === 'A' ? 'B' : 'A'}${text.at(-1)}`
    const rewrites = {
        'a new counter': (sealed: SealedRequest): SealedRequest => ({
            ...sealed,
            header: { ...sealed.header, counter: sealed.header.counter + 7 },
        }),
        'a later expiry': (sealed: SealedRequest): SealedRequest => ({
            ...sealed,
            header: {
                ...sealed.header,
                expiresAt: sealed.header.expiresAt + 1,
            },
        }),
        'a flipped signature byte': (sealed: SealedRequest): SealedRequest => ({
            ...sealed,
            signature: flipLast(sealed.signature),
        }),
    }

    for (const [name, rewrite] of Object.entries(rewrites)) {
        it(`a request rewritten with ${name} earns no reply that drops the keys`, async () => {
            const { mailbox, relay } = await relayWith({
                answer: answering({ type: 'rooms', rooms }),
                commandTimeoutMs: 200,
            })
            const connection = await connectionOver(mailbox, relay)
            mailbox.answersBadSignatures = true
            mailbox.tamperRequest = (sealed) =>
                sealed.header.requestId ===
                mailbox.wire.at(-1)?.header.requestId
                    ? rewrite(sealed)
                    : sealed
            try {
                await assert.rejects(connection.getRooms(), /timed out/)
                assert.ok(
                    mailbox.stored.length > 0 || mailbox.acks.flat().length > 0,
                    'the Controller answered the rewritten request'
                )
                assert.equal(connection.getPairingLoss(), null)
                assert.ok(
                    await mailbox.keyStore.load(FAKE_HOME_ID),
                    'keys kept'
                )
            } finally {
                connection.stop()
            }
        })
    }

    it('a genuine bad_signature refusal is not a reason to pair again', async () => {
        const { mailbox, relay } = await relayWith({
            answer: answering({ type: 'rooms', rooms }),
        })
        mailbox.answersBadSignatures = true
        mailbox.heldSigningKey = ed25519PublicKey(new Uint8Array(32).fill(5))
        const connection = await connectionOver(mailbox, relay)
        try {
            await assert.rejects(connection.getRooms(), {
                code: 'bad_signature',
            })
            assert.equal(connection.getPairingLoss(), null)
            assert.ok(await mailbox.keyStore.load(FAKE_HOME_ID), 'keys kept')
        } finally {
            connection.stop()
        }
    })

    it('Core drops a bad signature, so the request just times out', async () => {
        await withRelay(
            {
                answer: answering({ type: 'rooms', rooms }),
                commandTimeoutMs: 150,
            },
            async ({ mailbox, relay }) => {
                mailbox.heldSigningKey = ed25519PublicKey(
                    new Uint8Array(32).fill(5)
                )
                await assert.rejects(relay.getRooms(), /timed out/)
                assert.equal(mailbox.stored.length, 0)
            }
        )
    })
})

describe('RelayTransport recovers from signed refusals', () => {
    it('re-addresses to the identity epoch the Controller names, and keeps it', async () => {
        await withRelay(
            {
                answer: answering({ type: 'rooms', rooms }),
                identityEpoch: 3,
            },
            async ({ mailbox, relay }) => {
                assert.deepEqual(await relay.getRooms(), rooms)
                const epochs = mailbox.wire.map((s) => s.header.identityEpoch)
                assert.equal(epochs[0], 1)
                assert.equal(epochs.at(-1), 3)
                const record = await mailbox.keyStore.load(FAKE_HOME_ID)
                assert.equal(record?.enrollment.identityEpoch, 3)

                mailbox.wire.length = 0
                await relay.getRooms()
                assert.deepEqual(
                    mailbox.wire.map((s) => s.header.identityEpoch),
                    [3]
                )
            }
        )
    })

    it('moves its counter past the window when its counters were lost', async () => {
        const { mailbox, relay } = await relayWith({
            answer: answering({ type: 'rooms', rooms }),
        })
        mailbox.window = { highest: 500, seen: 1n }
        await relay.connect()
        try {
            assert.deepEqual(await relay.getRooms(), rooms)
            const counters = mailbox.wire.map((s) => s.header.counter)
            assert.ok(
                counters.some((counter) => counter > 500),
                `${counters}`
            )
        } finally {
            relay.disconnect()
        }
    })

    it('sends a retry as the same request, so a stored outcome answers it', async () => {
        await withRelay(
            {
                answer: answering({
                    type: 'room',
                    room: { id: 'den', name: 'Den' },
                }),
            },
            async ({ mailbox, relay }) => {
                mailbox.identityEpoch = 2
                await relay.createRoom({ name: 'Den' })
                const sends = mailbox.wire.filter(
                    (s) =>
                        s.header.requestId ===
                        mailbox.wire.at(-1)?.header.requestId
                )
                assert.equal(sends.length, 2)
                assert.notEqual(
                    sends[0]?.header.counter,
                    sends[1]?.header.counter
                )
                assert.deepEqual(actions(mailbox), [
                    { type: 'createRoom', name: 'Den' },
                ])
            }
        )
    })

    it('tells the user to pair again when the Controller no longer knows it', async () => {
        await withRelay({}, async ({ mailbox, relay }) => {
            mailbox.paired = false
            await assert.rejects(relay.getRooms(), {
                code: 'unknown_access_client',
            })
        })
    })
})

describe('RelayTransport reads the signed Membership routing projection', () => {
    const epochsSent = (mailbox: FakeRelayMailbox) => [
        ...new Set(mailbox.wire.map((s) => s.header.identityEpoch)),
    ]

    it('takes the identity epoch from the verified projection, so no refusal is needed', async () => {
        const { mailbox, relay } = await relayWith({
            answer: answering({ type: 'rooms', rooms }),
            identityEpoch: 3,
        })
        await mailbox.publishMembership({ identityEpoch: 3 })
        await relay.connect()
        try {
            assert.deepEqual(await relay.getRooms(), rooms)
            assert.deepEqual(epochsSent(mailbox), [3])
            const record = await mailbox.keyStore.load(FAKE_HOME_ID)
            assert.equal(record?.enrollment.identityEpoch, 3)
            assert.deepEqual(
                [...new Set(mailbox.membershipReads)],
                ['membership-1']
            )
        } finally {
            relay.disconnect()
        }
    })

    it('picks up a restored Home’s new epoch from a newer projection', async () => {
        await withRelay(
            {
                answer: answering({ type: 'rooms', rooms }),
                membershipRefreshMs: 0,
            },
            async ({ mailbox, relay }) => {
                await mailbox.publishMembership()
                await relay.getRooms()
                mailbox.identityEpoch = 2
                await mailbox.publishMembership({ identityEpoch: 2 })

                mailbox.wire.length = 0
                await relay.getRooms()
                assert.deepEqual(epochsSent(mailbox), [2])
            }
        )
    })

    it('never trusts a projection it cannot verify or that is not its own', async () => {
        await withRelay(
            {
                answer: answering({ type: 'rooms', rooms }),
                membershipRefreshMs: 0,
            },
            async ({ mailbox, relay }) => {
                await mailbox.publishMembership(
                    { identityEpoch: 9 },
                    { impostor: true }
                )
                mailbox.wire.length = 0
                await relay.getRooms()
                assert.deepEqual(epochsSent(mailbox), [1])

                await mailbox.publishMembership({
                    identityEpoch: 9,
                    controllerId: 'nemu_fedcba9876543210',
                })
                mailbox.wire.length = 0
                await relay.getRooms()
                assert.deepEqual(epochsSent(mailbox), [1])
            }
        )
    })

    it('never moves back to an older epoch', async () => {
        await withRelay(
            {
                answer: answering({ type: 'rooms', rooms }),
                identityEpoch: 4,
                enrollment: { identityEpoch: 4 },
                membershipRefreshMs: 0,
            },
            async ({ mailbox, relay }) => {
                await mailbox.publishMembership({ identityEpoch: 2 })
                mailbox.wire.length = 0
                await relay.getRooms()
                assert.deepEqual(epochsSent(mailbox), [4])
            }
        )
    })

    it('keeps the signed refusal as a backstop when no projection is published', async () => {
        await withRelay(
            { answer: answering({ type: 'rooms', rooms }), identityEpoch: 2 },
            async ({ mailbox, relay }) => {
                assert.deepEqual(await relay.getRooms(), rooms)
                assert.equal(mailbox.wire.at(-1)?.header.identityEpoch, 2)
            }
        )
    })

    it('says the Membership ended once the Controller signed it ended', async () => {
        await withRelay(
            { answer: answering({ type: 'rooms', rooms }) },
            async ({ mailbox, relay }) => {
                await mailbox.publishMembership()
                await relay.getRooms()
                await mailbox.publishMembership({ state: 'ended' })
                await assert.rejects(relay.getRooms(), {
                    code: 'membership_ended',
                })
            }
        )
    })

    it('does not end anything on a refusal it cannot verify', async () => {
        await withRelay(
            { answer: answering({ type: 'rooms', rooms }) },
            async ({ mailbox, relay }) => {
                await mailbox.publishMembership(
                    { state: 'ended' },
                    { impostor: true }
                )
                await assert.rejects(relay.getRooms(), {
                    code: 'no_membership',
                })
                assert.ok(await mailbox.keyStore.load(FAKE_HOME_ID))
            }
        )
    })
})

describe('RelayTransport writes while disconnected', () => {
    const writes: Record<string, (relay: RelayTransport) => Promise<unknown>> =
        {
            sendCommand: (relay) =>
                relay.sendCommand({
                    deviceId: 'lamp',
                    payload: { state: 'ON' },
                }),
            renameDevice: (relay) =>
                relay.renameDevice({ deviceId: 'lamp', name: 'Lamp' }),
            assignRoom: (relay) =>
                relay.assignRoom({ deviceId: 'lamp', roomId: null }),
            removeDevice: (relay) => relay.removeDevice('lamp'),
            patchOutlet: (relay) =>
                relay.patchOutlet('strip', '1', { name: 'Kettle' }),
            createRoom: (relay) => relay.createRoom({ name: 'Den' }),
            updateRoom: (relay) =>
                relay.renameRoom({ roomId: 'den', name: 'Den' }),
            deleteRoom: (relay) => relay.deleteRoom('den', null),
            permitJoin: (relay) => relay.permitJoin(180),
            cancelMatterCommission: (relay) => relay.cancelMatterCommission(),
            installRelease: (relay) => relay.installRelease('0.4.10'),
            rollbackRelease: (relay) => relay.rollbackRelease(),
            installOsRelease: (relay) => relay.installOsRelease(),
            restartService: (relay) => relay.restartService('zigbee'),
            switchReleaseChannel: (relay) =>
                relay.switchReleaseChannel('canary'),
            designateHomeMeter: (relay) =>
                relay.designateHomeMeter({
                    powerCapabilityId: null,
                    importedEnergyCapabilityId: null,
                }),
            inviteMember: (relay) => relay.inviteMember('a@example.com'),
            removeMember: (relay) => relay.removeMember('m'),
            revokeAccessClient: (relay) => relay.revokeAccessClient('ac'),
            decideAccessClientApproval: (relay) =>
                relay.decideAccessClientApproval('apr_1', 'approve'),
            approveChannelHandoff: (relay) =>
                relay.approveChannelHandoff({
                    dashboard: 'canary',
                    pairingToken: 'pairing-token',
                    signingKey: 'new-signing-key',
                    encryptionKey: 'new-encryption-key',
                }),
            revokeCurrentAccessClient: (relay) =>
                relay.revokeCurrentAccessClient(),
            leaveHome: (relay) => relay.leaveHome(),
        }

    for (const [name, write] of Object.entries(writes)) {
        it(`refuses ${name} without handing it to Convex`, async () => {
            const { mailbox, relay } = await relayWith({ connected: false })
            await assert.rejects(write(relay), { code: 'relay_disconnected' })
            assert.deepEqual(mailbox.wire, [])
        })
    }

    it('gives up on a write the socket dropped by its expiry', async () => {
        const { mailbox, relay } = await relayWith({ commandTimeoutMs: 20 })
        await relay.connect()
        try {
            const before = Date.now()
            await assert.rejects(relay.removeDevice('lamp'), /timed out/)
            const sealed = mailbox.wire.find(
                (s) => s.header.requestId === mailbox.pendingRequestIds().at(-1)
            )
            assert.ok(sealed)
            assert.ok(sealed.header.expiresAt >= before + 20)
            assert.ok(sealed.header.expiresAt <= Date.now() + 20)
        } finally {
            relay.disconnect()
        }
    })
})

describe('Channel handoff over Relay (ADR-0046)', () => {
    const offer = {
        dashboard: 'canary' as const,
        pairingToken: 'pairing-token',
        signingKey: 'new-signing-key',
        encryptionKey: 'new-encryption-key',
    }
    const grant = {
        controllerId: 'nemu_0123456789abcdef',
        accessClientId: 'ac-2',
        membershipId: 'mem-1',
        grant: 'eyJ.eyJ.sig',
        controllerEncryptionKey: 'controller-encryption-key',
        controllerEncryptionKeySignature: 'controller-signature',
    }

    it('seals the offer like any request and reads the grant and the signed encryption key', async () => {
        await withRelay(
            {
                answer: (message) =>
                    message.type === 'watchCapabilityChanges'
                        ? { type: 'capabilityWatchAck' }
                        : { type: 'channelHandoff', ...grant },
            },
            async ({ mailbox, relay }) => {
                assert.deepEqual(
                    await relay.approveChannelHandoff(offer),
                    grant
                )
                assert.deepEqual(actions(mailbox), [
                    { type: 'approveChannelHandoff', ...offer },
                ])
            }
        )
    })

    it('surfaces the Controller’s refusal code', async () => {
        await withRelay(
            {
                answer: answering({
                    type: 'commandResult',
                    ok: false,
                    error: {
                        code: 'channel_handoff_other_account',
                        message:
                            'A Channel handoff pairs only the approver’s own Account',
                    },
                }),
            },
            async ({ relay }) => {
                await assert.rejects(relay.approveChannelHandoff(offer), {
                    code: 'channel_handoff_other_account',
                })
            }
        )
    })
})

describe('Matter pairing codes and Wi-Fi credentials over Relay', () => {
    const GRANT = 'grant-held-by-this-client'
    const CODE = '34970112332'
    const WIFI = {
        wifiSsid: 'attic-network',
        wifiPassword: 'hunter22-secret',
    }

    function everythingConvexCanRead(
        envelope: SealedRequest | SealedResponse
    ): string {
        const opaque = [
            'enc' in envelope ? envelope.enc : '',
            envelope.ciphertext,
            envelope.signature,
        ]
        return [
            JSON.stringify(envelope),
            ...opaque.map((field) =>
                Buffer.from(field, 'base64url').toString('latin1')
            ),
        ].join('\n')
    }

    it('reach the Controller, and no envelope shows them or a bearer token', async () => {
        const matterWifi = {
            type: 'matterWifi',
            configured: true,
            networkName: WIFI.wifiSsid,
        }
        await withRelay(
            {
                enrollment: { grant: GRANT },
                answer: (message) =>
                    message.type === 'watchCapabilityChanges'
                        ? { type: 'capabilityWatchAck' }
                        : message.type === 'commissionMatter'
                          ? { type: 'commissionMatter', ok: true }
                          : matterWifi,
            },
            async ({ mailbox, relay }) => {
                const replies: SealedResponse[] = []
                mailbox.tamper = (sealed) => {
                    replies.push(structuredClone(sealed))
                    return sealed
                }
                const requestsBefore = mailbox.wire.length
                const saved = {
                    configured: true,
                    networkName: WIFI.wifiSsid,
                }

                assert.deepEqual(
                    await relay.commissionMatter({ code: CODE, ...WIFI }),
                    { ok: true }
                )
                assert.deepEqual(await relay.saveMatterWifi(WIFI), saved)
                assert.deepEqual(await relay.getMatterWifi(), saved)

                assert.deepEqual(actions(mailbox), [
                    { type: 'commissionMatter', code: CODE, ...WIFI },
                    { type: 'saveMatterWifi', ...WIFI },
                    { type: 'getMatterWifi' },
                ])
                const requests = mailbox.wire.slice(requestsBefore)
                assert.equal(requests.length, 3)
                assert.equal(replies.length, 3)
                for (const envelope of [...requests, ...replies]) {
                    const readable = everythingConvexCanRead(envelope)
                    for (const secret of [
                        CODE,
                        WIFI.wifiSsid,
                        WIFI.wifiPassword,
                        GRANT,
                        'Bearer',
                        'Matter',
                        'matter',
                    ]) {
                        assert.equal(readable.includes(secret), false, secret)
                    }
                }
            }
        )
    })
})

describe('Actions that need a Local link', () => {
    it('are never sealed for the Relay', async () => {
        const { mailbox, relay } = await relayWith()
        const sending = relay as unknown as {
            request(message: unknown): Promise<unknown>
        }
        for (const message of [
            { type: 'tailServiceLog', service: 'core' },
            { type: 'openUpdaterLink', offer: 'v=0' },
            { type: 'replaceRecoveryKey' },
            { type: 'saveLocalBackup' },
            { type: 'listControllerWifiNetworks' },
            { type: 'joinControllerWifi', ssid: 'home', password: 'hunter22' },
            { type: 'forgetControllerWifi' },
        ]) {
            await assert.rejects(sending.request(message), {
                code: 'needs_local_link',
            })
        }
        assert.deepEqual(mailbox.wire, [])
    })
})

describe('ControllerConnection over Relay', () => {
    it('uses Relay with keys and no bearer token', async () => {
        const mailbox = new FakeRelayMailbox({
            answer: answering({ type: 'rooms', rooms }),
        })
        await mailbox.pair()
        const connection = new ControllerConnection({
            reprobeIntervalMs: 60_000,
            controllerId: FAKE_HOME_ID,
            convex: mailbox.convex,
            relayApi: FAKE_RELAY_API,
            accessClientKeyStore: mailbox.keyStore,
            connectors: {},
        })
        await connection.start()
        try {
            assert.equal(connection.getStatus().mode, 'relay')
            assert.deepEqual(await connection.getRooms(), rooms)
        } finally {
            connection.stop()
        }
    })

    it('reports the Controller unreachable, Home network unknown, when only the Relay answers this device', async () => {
        const mailbox = new FakeRelayMailbox({ answer: () => undefined })
        await mailbox.pair()
        const connection = new ControllerConnection({
            reprobeIntervalMs: 60_000,
            controllerId: FAKE_HOME_ID,
            accessClientKeyStore: mailbox.keyStore,
            connectors: {
                createRelayTransport: ({ controllerId }) =>
                    new RelayTransport({
                        convex: mailbox.convex,
                        api: FAKE_RELAY_API,
                        controllerId,
                        keyStore: mailbox.keyStore,
                        counter: createMemoryRelayCounter(0),
                        pollIntervalMs: 1,
                        controllerProbeTimeoutMs: 50,
                    }),
            },
        })
        await connection.start()
        try {
            assert.equal(connection.getStatus().mode, 'offline')
            assert.deepEqual(connection.getUnreachable(), {
                homeNetwork: 'unknown',
                relay: true,
            })
        } finally {
            connection.stop()
        }
    })

    function relayConnection(
        mailbox: FakeRelayMailbox,
        options: { watchRenewalMs?: number } = {}
    ) {
        return new ControllerConnection({
            reprobeIntervalMs: 60_000,
            controllerId: FAKE_HOME_ID,
            accessClientKeyStore: mailbox.keyStore,
            connectors: {
                createRelayTransport: ({ controllerId }) =>
                    new RelayTransport({
                        convex: mailbox.convex,
                        api: FAKE_RELAY_API,
                        controllerId,
                        keyStore: mailbox.keyStore,
                        counter: createMemoryRelayCounter(0),
                        pollIntervalMs: 1,
                        controllerProbeTimeoutMs: 2_000,
                        watchRenewalMs: options.watchRenewalMs,
                    }),
            },
        })
    }

    it('reports pairing loss when the Controller refuses a revoked Access Client on attach', async () => {
        const mailbox = new FakeRelayMailbox({
            answer: answering({ type: 'rooms', rooms }),
        })
        await mailbox.pair()
        mailbox.revoke()
        const connection = relayConnection(mailbox)
        await connection.start()
        try {
            assert.equal(connection.getStatus().mode, 'offline')
            assert.deepEqual(connection.getPairingLoss(), {
                controllerId: FAKE_HOME_ID,
                reason: 'unknown_access_client',
            })
            assert.equal(connection.getUnreachable(), null)
            assert.equal(await mailbox.keyStore.load(FAKE_HOME_ID), null)
        } finally {
            connection.stop()
        }
    })

    it('reports pairing loss when the Controller refuses a watch renewal', async () => {
        const mailbox = new FakeRelayMailbox({ answer: watching })
        await mailbox.pair()
        const connection = relayConnection(mailbox, { watchRenewalMs: 20 })
        await connection.start()
        try {
            assert.equal(connection.getStatus().mode, 'relay')
            mailbox.revoke()
            await until(() => connection.getPairingLoss() !== null)
            assert.deepEqual(connection.getPairingLoss(), {
                controllerId: FAKE_HOME_ID,
                reason: 'unknown_access_client',
            })
            assert.equal(connection.getStatus().mode, 'offline')
            await tick(10)
            assert.equal(await mailbox.keyStore.load(FAKE_HOME_ID), null)
        } finally {
            connection.stop()
        }
    })

    it('still attaches when the Controller refuses the first watch for another reason', async () => {
        const mailbox = new FakeRelayMailbox({
            answer: (message) =>
                message.type === 'watchCapabilityChanges'
                    ? {
                          type: 'commandResult',
                          ok: false,
                          error: { code: 'rate_limited', message: 'Slow down' },
                      }
                    : { type: 'rooms', rooms },
        })
        await mailbox.pair()
        const connection = relayConnection(mailbox)
        await connection.start()
        try {
            assert.equal(connection.getStatus().mode, 'relay')
            assert.equal(connection.getPairingLoss(), null)
            assert.deepEqual(await connection.getRooms(), rooms)
        } finally {
            connection.stop()
        }
    })

    it('stays offline without keys for the Home', async () => {
        const mailbox = new FakeRelayMailbox()
        const connection = new ControllerConnection({
            reprobeIntervalMs: 60_000,
            controllerId: FAKE_HOME_ID,
            convex: mailbox.convex,
            relayApi: FAKE_RELAY_API,
            accessClientKeyStore: mailbox.keyStore,
            connectors: {},
        })
        await connection.start()
        try {
            assert.equal(connection.getStatus().mode, 'offline')
            assert.deepEqual(mailbox.wire, [])
        } finally {
            connection.stop()
        }
    })
})

describe('Relay without a network', () => {
    async function settle(): Promise<void> {
        for (let i = 0; i < 20; i++) {
            await new Promise((resolve) => setImmediate(resolve))
        }
    }

    it('refuses to connect while Convex is unreachable', async () => {
        const { mailbox, relay } = await relayWith({
            connected: false,
            connectTimeoutMs: 10,
        })
        try {
            await assert.rejects(relay.connect(), {
                code: 'relay_disconnected',
            })
            assert.deepEqual(mailbox.wire, [])
            assert.deepEqual(mailbox.watches, [])
        } finally {
            relay.disconnect()
        }
    })

    it('refuses to connect while the Controller answers nothing', async () => {
        const { mailbox, relay } = await relayWith({
            answer: () => undefined,
            controllerProbeTimeoutMs: 50,
        })
        try {
            await assert.rejects(relay.connect(), /timed out/)
            assert.deepEqual(
                mailbox.opened.map((m) => m.type),
                ['watchCapabilityChanges']
            )
        } finally {
            relay.disconnect()
        }
    })

    it('connects once Convex reaches the network', async () => {
        const { mailbox, relay } = await relayWith({ connected: false })
        const connecting = relay.connect()
        await settle()
        mailbox.connected = true
        await connecting
        relay.disconnect()
    })

    it('starts nothing when disconnected before Convex reaches the network', async () => {
        const { mailbox, relay } = await relayWith({ connected: false })
        const connecting = relay.connect()
        await settle()
        relay.disconnect()
        mailbox.connected = true

        await assert.rejects(connecting, { code: 'relay_disconnected' })
        await settle()
        assert.deepEqual(mailbox.wire, [])
        assert.deepEqual(mailbox.watches, [])
    })

    describe('a phone in airplane mode', () => {
        const reprobeIntervalMs = 1_000
        beforeEach(() => mock.timers.enable({ apis: ['setInterval'] }))
        afterEach(() => mock.timers.reset())

        it('stays offline until the network returns', async () => {
            const mailbox = new FakeRelayMailbox({ connected: false })
            await mailbox.pair()
            const connection = new ControllerConnection({
                reprobeIntervalMs,
                controllerId: FAKE_HOME_ID,
                accessClientKeyStore: mailbox.keyStore,
                connectors: {
                    createRelayTransport: ({ controllerId }) =>
                        new RelayTransport({
                            convex: mailbox.convex,
                            api: FAKE_RELAY_API,
                            controllerId,
                            keyStore: mailbox.keyStore,
                            counter: createMemoryRelayCounter(0),
                            pollIntervalMs: 1,
                            connectTimeoutMs: 1,
                        }),
                },
            })
            const modes: string[] = []
            connection.subscribeStatus((status) => modes.push(status.mode))
            try {
                await connection.start()
                mock.timers.tick(reprobeIntervalMs)
                await settle()
                assert.equal(connection.getStatus().mode, 'offline')
                assert.ok(!modes.includes('relay'), modes.join(' '))
                await assert.rejects(
                    connection.sendCommand({
                        deviceId: 'lamp',
                        payload: { state: 'ON' },
                    }),
                    { code: NOT_CONNECTED_ERROR_CODE }
                )

                mailbox.connected = true
                mock.timers.tick(reprobeIntervalMs)
                await settle()
                assert.equal(connection.getStatus().mode, 'relay')
            } finally {
                connection.stop()
            }
        })
    })
})

describe('RelayTransport outcomes, as on LAN', () => {
    it('leaves the Home with no arguments', async () => {
        await withRelay(
            { answer: answering({ type: 'commandResult', ok: true }) },
            async ({ mailbox, relay }) => {
                await relay.leaveHome()
                assert.deepEqual(actions(mailbox), [{ type: 'leaveHome' }])
            }
        )
    })

    it('keeps error details', async () => {
        const details = { roomId: 'attic' }
        await withRelay(
            {
                answer: answering({
                    type: 'commandResult',
                    ok: false,
                    error: {
                        code: 'destination_not_found',
                        message: 'The destination Room no longer exists',
                        details,
                    },
                }),
            },
            async ({ relay }) => {
                await assert.rejects(relay.deleteRoom('den', 'attic'), {
                    code: 'destination_not_found',
                    details,
                })
            }
        )
    })

    it('surfaces the Controller’s error code', async () => {
        await withRelay(
            {
                answer: answering({
                    type: 'commandResult',
                    ok: false,
                    error: {
                        code: 'last_owner',
                        message: 'The last Owner cannot leave the Home',
                    },
                }),
            },
            async ({ relay }) => {
                await assert.rejects(relay.leaveHome(), { code: 'last_owner' })
                await assert.rejects(relay.revokeCurrentAccessClient(), {
                    code: 'last_owner',
                })
                await assert.rejects(relay.getDevices(), { code: 'last_owner' })
            }
        )
    })

    it('sends each setup request and reads the same outcomes as LAN', async () => {
        const lamp = {
            id: 'lamp',
            name: 'Desk lamp',
            type: 'light',
            online: true,
        }
        await withRelay(
            {
                answer: (message) => {
                    if (message.type === 'watchCapabilityChanges') {
                        return { type: 'capabilityWatchAck' }
                    }
                    if (
                        message.type === 'createRoom' ||
                        message.type === 'updateRoom'
                    ) {
                        return {
                            type: 'room',
                            room: { id: 'den', name: 'Den' },
                        }
                    }
                    if (
                        message.type === 'removeDevice' ||
                        message.type === 'patchOutlet' ||
                        message.type === 'deleteRoom'
                    ) {
                        return { type: 'commandResult', ok: true }
                    }
                    return { type: 'device', device: lamp }
                },
            },
            async ({ mailbox, relay }) => {
                assert.equal(
                    (
                        await relay.renameDevice({
                            deviceId: 'lamp',
                            name: 'Desk lamp',
                        })
                    ).name,
                    'Desk lamp'
                )
                await relay.assignRoom({
                    deviceId: 'strip',
                    componentId: 'l2',
                    roomId: null,
                })
                await relay.removeDevice('lamp')
                await relay.patchOutlet('strip', '1', { name: 'Kettle' })
                assert.deepEqual(await relay.createRoom({ name: 'Den' }), {
                    id: 'den',
                    name: 'Den',
                })
                await relay.renameRoom({ roomId: 'den', name: 'Den' })
                await relay.deleteRoom('den', 'hall')
                await relay.deleteRoom('den', null)
                assert.deepEqual(actions(mailbox), [
                    {
                        type: 'renameDevice',
                        deviceId: 'lamp',
                        name: 'Desk lamp',
                    },
                    {
                        type: 'assignRoom',
                        deviceId: 'strip',
                        componentId: 'l2',
                        roomId: null,
                    },
                    { type: 'removeDevice', deviceId: 'lamp' },
                    {
                        type: 'patchOutlet',
                        deviceId: 'strip',
                        outletId: '1',
                        name: 'Kettle',
                    },
                    { type: 'createRoom', name: 'Den' },
                    { type: 'updateRoom', roomId: 'den', name: 'Den' },
                    {
                        type: 'deleteRoom',
                        roomId: 'den',
                        destinationRoomId: 'hall',
                    },
                    {
                        type: 'deleteRoom',
                        roomId: 'den',
                        destinationRoomId: null,
                    },
                ])
            }
        )
    })

    it('checks the Room before renaming, so a bad roomId changes nothing', async () => {
        await withRelay(
            {
                answer: answering({
                    type: 'commandResult',
                    ok: false,
                    error: {
                        code: 'room_not_found',
                        message: 'Room not found',
                    },
                }),
            },
            async ({ mailbox, relay }) => {
                await assert.rejects(
                    relay.patchDevice('lamp', {
                        name: 'Desk lamp',
                        roomId: 'gone',
                    }),
                    { code: 'room_not_found' }
                )
                assert.deepEqual(
                    actions(mailbox).map((m) => m.type),
                    ['assignRoom']
                )
            }
        )
    })
})

describe('RelayTransport acknowledges Relay replies', () => {
    it('reports every read of the mailbox once, with the next acknowledgement', async () => {
        await withRelay({}, async ({ mailbox, relay }) => {
            for (let round = 0; round < 2; round++) {
                const result = relay.getRooms()
                await until(() => mailbox.pendingRequestIds().length > 0)
                await tick()
                await mailbox.respond(mailbox.pendingRequestIds()[0] ?? '', {
                    type: 'rooms',
                    rooms,
                })
                const before = mailbox.acks.length
                await result
                await until(() => mailbox.acks.length > before)
            }
            assert.ok(mailbox.reportedReads > mailbox.acks.length)
            assert.ok(mailbox.reportedReads <= mailbox.queried.length)
        })
    })

    it('acknowledges a request’s reply once it has it, and only then', async () => {
        await withRelay({}, async ({ mailbox, relay }) => {
            await until(() => mailbox.stored.length === 0)

            const result = relay.getRooms()
            await until(() => mailbox.pendingRequestIds().length > 0)
            await tick()
            const acked = mailbox.acks.length
            const requestId = mailbox.pendingRequestIds()[0] ?? ''
            const replyId = await mailbox.respond(requestId, {
                type: 'rooms',
                rooms,
            })
            assert.deepEqual(await result, rooms)
            await until(() => mailbox.acks.length > acked)
            assert.deepEqual(mailbox.acks.at(-1), [replyId])
            assert.deepEqual(mailbox.stored, [])
        })
    })

    it('emits a commandResult event once per Command', async () => {
        await withRelay(
            {
                answer: answering({
                    type: 'commandResult',
                    ok: true,
                    outcome: 'confirmed',
                }),
            },
            async ({ relay }) => {
                const events: Array<{ type: string; requestId?: string }> = []
                relay.subscribeEvents((event) =>
                    events.push(event as (typeof events)[number])
                )
                const result = await relay.sendCommand({
                    deviceId: 'lamp',
                    payload: { state: 'ON' },
                })
                assert.equal(result.ok, true)
                assert.equal(result.outcome, 'confirmed')
                await tick(20)
                assert.deepEqual(
                    events
                        .filter((e) => e.type === 'commandResult')
                        .map((e) => e.requestId),
                    [result.requestId]
                )
            }
        )
    })

    it('reads a History query result', async () => {
        await withRelay(
            {
                answer: (message, header) =>
                    message.type === 'historyQuery'
                        ? {
                              type: 'historyQueryResult',
                              requestId: header.requestId,
                              asOf: '2026-11-25T12:00:00.000Z',
                              incomplete: false,
                              series: [],
                              reasons: [],
                          }
                        : { type: 'capabilityWatchAck' },
            },
            async ({ mailbox, relay }) => {
                const read = await relay.queryHistory({
                    cursor: 'next-page',
                } as unknown as Parameters<typeof relay.queryHistory>[0])
                assert.equal(read.type, 'historyQueryResult')
                await until(() => mailbox.stored.length === 0)
            }
        )
    })

    it('ignores a failing acknowledge: requests still resolve', async () => {
        await withRelay(
            { answer: answering({ type: 'rooms', rooms }) },
            async ({ mailbox, relay }) => {
                mailbox.failAcknowledge = true
                assert.deepEqual(await relay.getRooms(), rooms)
                assert.deepEqual(await relay.getRooms(), rooms)
            }
        )
    })
})

const capabilityReading = {
    capabilityId: '6f1d7c6a-6a2e-4d0a-9c3e-3d6c1b9a4e21',
    device: { protocol: 'matter', externalId: 'plug-1' },
    physicalScope: { kind: 'device' },
    kind: 'power',
    value: { value: 1500, scale: 3, constraintRevisionId: 'limits-1' },
    availability: { status: 'available' },
    observedAt: '2026-10-09T18:00:00.000Z',
    receivedAt: '2026-10-09T18:00:01.000Z',
    revision: 4,
}

const capabilityChange = (revision: number) => ({
    type: 'capabilityChange',
    epoch: '2b7e1c4a-8f3d-4a6b-9c1e-5d8a7b6c4e32',
    revision,
    state: { ...capabilityReading, revision },
})

const watching: FakeAnswer = (message) => {
    if (message.type === 'watchCapabilityChanges') {
        return { type: 'capabilityWatchAck' }
    }
    if (message.type === 'getCapabilitySnapshot') {
        return {
            type: 'capabilitySnapshot',
            epoch: '2b7e1c4a-8f3d-4a6b-9c1e-5d8a7b6c4e32',
            revision: 9,
            capabilities: [],
        }
    }
    return undefined
}

async function withWatch(
    setup: Setup & { watchRenewalMs?: number },
    body: (
        ctx: Awaited<ReturnType<typeof relayWith>> & {
            events: Array<{ type: string } & Record<string, unknown>>
        }
    ) => Promise<void>
) {
    const ctx = await relayWith({ answer: watching, ...setup })
    const relay = new RelayTransport({
        convex: ctx.mailbox.convex,
        api: FAKE_RELAY_API,
        controllerId: FAKE_HOME_ID,
        keyStore: ctx.mailbox.keyStore,
        counter: createMemoryRelayCounter(0),
        pollIntervalMs: 1,
        commandTimeoutMs: 2_000,
        watchRenewalMs: setup.watchRenewalMs,
    })
    const events: Array<{ type: string } & Record<string, unknown>> = []
    relay.subscribeEvents((event) => {
        events.push(event as never)
    })
    await relay.connect()
    try {
        await until(() => ctx.mailbox.watches.length === 1)
        await body({ ...ctx, relay, events })
    } finally {
        relay.disconnect()
    }
}

const changes = (events: Array<{ type: string } & Record<string, unknown>>) =>
    events.filter((e) => e.type === 'capabilityChange').map((e) => e.revision)

describe('RelayTransport capability pushes', () => {
    it('emits each sealed push and acknowledges it', async () => {
        await withWatch({}, async ({ mailbox, events }) => {
            const [first] = await mailbox.push(capabilityChange(5))
            const [second] = await mailbox.push(capabilityChange(6))
            await until(() => changes(events).length === 2)
            assert.deepEqual(changes(events), [5, 6])
            assert.deepEqual(events[0], capabilityChange(5))
            await until(() => mailbox.storedPushes().length === 0)
            assert.ok(mailbox.acks.flat().includes(first ?? ''))
            assert.ok(mailbox.acks.flat().includes(second ?? ''))
        })
    })

    it('leaves Convex only the push header and opaque bytes', async () => {
        await withWatch({}, async ({ mailbox }) => {
            await mailbox.push(capabilityChange(5))
            const [push] = mailbox.storedPushes()
            assert.ok(push)
            assert.deepEqual(Object.keys(push).sort(), [
                'ciphertext',
                'header',
                'signature',
            ])
            assert.deepEqual(Object.keys(push.header).sort(), [
                'accessClientId',
                'controllerId',
                'counter',
                'identityEpoch',
                'requestId',
            ])
            const wire = JSON.stringify(push)
            for (const secret of ['capabilityChange', 'plug-1', 'power']) {
                assert.equal(wire.includes(secret), false, secret)
            }
        })
    })

    it('ignores pushes Convex forged or an impostor signed', async () => {
        await withWatch({}, async ({ mailbox, events }) => {
            const forged = mailbox.forgePush(1)
            mailbox.impostor = true
            const impostor = await mailbox.push(capabilityChange(5))
            mailbox.impostor = false
            await until(() =>
                [forged, ...impostor].every((id) =>
                    mailbox.acks.flat().includes(id)
                )
            )
            assert.deepEqual(changes(events), [])
            await mailbox.push(capabilityChange(6))
            await until(() => changes(events).length === 1)
            assert.deepEqual(changes(events), [6])
        })
    })

    it('rejects a replayed push counter', async () => {
        await withWatch({}, async ({ mailbox, events }) => {
            const sealed = await mailbox.sealPush(capabilityChange(5))
            mailbox.deliver(sealed)
            await until(() => changes(events).length === 1)
            const replay = mailbox.deliver(sealed)
            await until(() => mailbox.acks.flat().includes(replay))
            await tick()
            assert.deepEqual(changes(events), [5])
        })
    })

    it('rejects a push older than one it already applied', async () => {
        await withWatch({}, async ({ mailbox, events }) => {
            const first = await mailbox.sealPush(capabilityChange(5))
            const second = await mailbox.sealPush(capabilityChange(6))
            mailbox.deliver(second)
            await until(() => changes(events).length === 1)
            const late = mailbox.deliver(first)
            await until(() => mailbox.acks.flat().includes(late))
            await tick()
            assert.deepEqual(changes(events), [6])
        })
    })

    it('applies pushes listed out of order in counter order', async () => {
        await withWatch({}, async ({ mailbox, events }) => {
            const first = await mailbox.sealPush(capabilityChange(5))
            const second = await mailbox.sealPush(capabilityChange(6))
            mailbox.deliver(second)
            mailbox.deliver(first)
            await until(() => changes(events).length === 2)
            assert.deepEqual(changes(events), [5, 6])
        })
    })

    it('re-reads the snapshot when a push counter skips', async () => {
        await withWatch({}, async ({ mailbox, events }) => {
            await mailbox.sealPush(capabilityChange(5))
            await mailbox.push(capabilityChange(6))
            await until(() =>
                events.some((e) => e.type === 'capabilitySnapshot')
            )
            assert.deepEqual(changes(events), [6])
            assert.ok(
                mailbox.opened.some((m) => m.type === 'getCapabilitySnapshot')
            )
        })
    })

    it('renews by naming its watch, and reads leftovers of the old one', async () => {
        await withWatch({ watchRenewalMs: 60 }, async ({ mailbox, events }) => {
            const firstWatch = mailbox.watchRequestIds()[0] ?? ''
            const leftover = await mailbox.sealPush(
                capabilityChange(5),
                firstWatch
            )
            await until(() => !mailbox.watchRequestIds().includes(firstWatch))
            const renewal = mailbox.opened.find(
                (m) =>
                    m.type === 'watchCapabilityChanges' &&
                    m.renews === firstWatch
            )
            assert.ok(renewal, 'the renewal names the watch it renews')
            assert.equal(mailbox.watches.length, 1)
            mailbox.deliver(leftover)
            await mailbox.push(capabilityChange(6))
            await until(() => changes(events).length === 2)
            assert.deepEqual(changes(events), [5, 6])
        })
    })

    it('gives two tabs of one Access Client a watch each', async () => {
        await withWatch({}, async ({ mailbox, events }) => {
            const tab = new RelayTransport({
                convex: mailbox.convex,
                api: FAKE_RELAY_API,
                controllerId: FAKE_HOME_ID,
                keyStore: mailbox.keyStore,
                counter: createMemoryRelayCounter(1_000),
                pollIntervalMs: 1,
            })
            const tabEvents: unknown[] = []
            tab.subscribeEvents((event) => {
                tabEvents.push(event)
            })
            await tab.connect()
            try {
                await until(() => mailbox.watches.length === 2)
                await mailbox.push(capabilityChange(5))
                await until(
                    () => changes(events).length === 1 && tabEvents.length === 1
                )
            } finally {
                tab.disconnect()
            }
        })
    })

    it('stops watching once the Controller says to pair again', async () => {
        await withWatch({ watchRenewalMs: 20 }, async ({ mailbox, events }) => {
            const watch = mailbox.watchRequestIds()[0] ?? ''
            const pollsOfWatch = () =>
                mailbox.queried.filter((ids) => ids.includes(watch)).length
            mailbox.revoke()
            await until(() =>
                mailbox.wire.some((sealed) => sealed.header.requestId !== watch)
            )
            await tick(40)
            const polls = pollsOfWatch()
            await tick(40)
            assert.equal(pollsOfWatch(), polls)
            assert.deepEqual(changes(events), [])
        })
    })
})

const steps = (events: Array<{ type: string } & Record<string, unknown>>) =>
    events.filter((e) => e.type === 'commissioningStep')

describe('RelayTransport commissioning progress', () => {
    const discovering = {
        type: 'commissioningStep',
        status: 'active',
        step: 'discovering',
    }
    const failed = {
        type: 'commissioningStep',
        status: 'failed',
        step: 'configuring_network',
        reason: 'network_rejected',
    }

    it('emits each step sealed on the capability watch, in counter order', async () => {
        await withWatch({}, async ({ mailbox, events }) => {
            await mailbox.push(discovering)
            await mailbox.push(capabilityChange(5))
            await mailbox.push(failed)
            await mailbox.push(discovering)
            await until(() => events.length === 4)
            assert.deepEqual(events, [
                discovering,
                capabilityChange(5),
                failed,
                discovering,
            ])
            await until(() => mailbox.storedPushes().length === 0)
        })
    })

    it('leaves Convex only the push header and opaque bytes', async () => {
        await withWatch({}, async ({ mailbox }) => {
            await mailbox.push(failed)
            const [push] = mailbox.storedPushes()
            assert.ok(push)
            assert.equal(push.header.counter, 1)
            const wire = JSON.stringify(push)
            for (const clear of [
                'commissioningStep',
                'configuring_network',
                'network_rejected',
            ]) {
                assert.equal(wire.includes(clear), false, clear)
            }
        })
    })

    it('never emits a step that carries a pairing code, passcode or Wi‑Fi credential', async () => {
        const secrets: Record<string, string> = {
            code: '34970112332',
            pairingCode: 'MT:Y.K9042C00KA0648G00',
            passcode: '20202021',
            wifiSsid: 'home-ssid',
            wifiPassword: 'hunter2',
            message: 'pairing code 34970112332 was refused',
        }
        await withWatch({}, async ({ mailbox, events }) => {
            for (const [key, value] of Object.entries(secrets)) {
                await mailbox.push({ ...discovering, [key]: value })
            }
            await mailbox.push({ ...discovering, step: '34970112332' })
            await mailbox.push(failed)
            await until(() => steps(events).length === 1)
            await until(() => mailbox.storedPushes().length === 0)
            assert.deepEqual(steps(events), [failed])
            const emitted = JSON.stringify(events)
            for (const secret of Object.values(secrets)) {
                assert.equal(emitted.includes(secret), false, secret)
            }
        })
    })

    it('ignores a step Convex forged or an impostor signed', async () => {
        await withWatch({}, async ({ mailbox, events }) => {
            mailbox.impostor = true
            const impostor = await mailbox.push(failed)
            mailbox.impostor = false
            await until(() =>
                impostor.every((id) => mailbox.acks.flat().includes(id))
            )
            assert.deepEqual(steps(events), [])
            await mailbox.push(discovering)
            await until(() => steps(events).length === 1)
            assert.deepEqual(steps(events), [discovering])
        })
    })
})

describe('RelayTransport Access Client approvals', () => {
    const approval = {
        approvalId: 'apr_1',
        membershipId: 'mem_1',
        email: 'sam@example.com',
        label: 'Sam’s phone',
        createdAt: '2026-11-29T10:00:00Z',
        expiresAt: '2026-11-29T10:05:00Z',
        state: 'pending' as const,
    }

    it('emits requests and decisions pushed on the capability watch', async () => {
        await withWatch({}, async ({ mailbox, events }) => {
            const pending = { type: 'accessClientApproval', approval }
            const denied = {
                type: 'accessClientApproval',
                approval: { ...approval, state: 'denied' },
            }
            await mailbox.push(pending)
            await mailbox.push(denied)
            await until(() => events.length === 2)
            assert.deepEqual(events, [pending, denied])
        })
    })

    it('lists pending requests and decides one, sealed like any request', async () => {
        await withRelay(
            {
                answer: (message) => {
                    if (message.type === 'watchCapabilityChanges') {
                        return { type: 'capabilityWatchAck' }
                    }
                    if (message.type === 'listAccessClientApprovals') {
                        return {
                            type: 'accessClientApprovals',
                            approvals: [approval],
                        }
                    }
                    return {
                        type: 'accessClientApproval',
                        approval: { ...approval, state: 'denied' },
                    }
                },
            },
            async ({ mailbox, relay }) => {
                assert.deepEqual(await relay.listAccessClientApprovals(), [
                    approval,
                ])
                assert.equal(
                    (await relay.decideAccessClientApproval('apr_1', 'deny'))
                        .state,
                    'denied'
                )
                assert.deepEqual(actions(mailbox), [
                    { type: 'listAccessClientApprovals' },
                    {
                        type: 'decideAccessClientApproval',
                        approvalId: 'apr_1',
                        decision: 'deny',
                    },
                ])
            }
        )
    })

    it('surfaces the Controller’s refusal code', async () => {
        await withRelay(
            {
                answer: answering({
                    type: 'commandResult',
                    ok: false,
                    error: {
                        code: 'approval_not_found',
                        message: 'No such approval request',
                    },
                }),
            },
            async ({ relay }) => {
                await assert.rejects(
                    relay.decideAccessClientApproval('apr_1', 'approve'),
                    { code: 'approval_not_found' }
                )
                await assert.rejects(relay.listAccessClientApprovals(), {
                    code: 'approval_not_found',
                })
            }
        )
    })
})

describe('Controller features in the session over Relay (NEM-412)', () => {
    it('reads the features the Controller announces', async () => {
        await withRelay(
            {
                answer: answering({
                    type: 'session',
                    role: 'owner',
                    features: ['automations'],
                }),
            },
            async ({ relay }) => {
                assert.deepEqual(await relay.getSession(), {
                    role: 'owner',
                    features: ['automations'],
                })
            }
        )
    })
})

describe('Automation requests over Relay (NEM-412)', () => {
    const AUTOMATION = '0b7e6a30-11f1-4b8f-a3a1-5d6a3c2b9e10'
    const RUN = '0b7e6a30-11f1-4b8f-a3a1-5d6a3c2b9e12'
    const LAMP = '6f1c0a52-4a7e-4f0e-9d0f-2f4c1d1e8a01'
    const AT = '2026-12-04T07:00:00Z'
    const input = {
        name: 'Lamp at seven',
        enabled: true,
        triggers: [
            {
                kind: 'time' as const,
                time: '07:00',
                weekdays: ['mon' as const],
            },
        ],
        conditions: [],
        actions: [{ deviceId: LAMP, payload: { state: 'ON' } }],
    }
    const automation = {
        id: AUTOMATION,
        name: input.name,
        enabled: true,
        needsAttention: null,
        createdBy: { accountId: 'user_1', name: 'Ada' },
        lastEditedBy: null,
        createdAt: AT,
        updatedAt: AT,
        triggers: [{ ...input.triggers[0], id: RUN }],
        conditions: [],
        actions: [{ ...input.actions[0], deviceName: 'Lamp' }],
    }
    const summary = {
        id: AUTOMATION,
        name: input.name,
        enabled: true,
        needsAttention: null,
        triggerKinds: ['time'],
        firstTrigger: automation.triggers[0],
        conditionCount: 0,
        actionCount: 1,
        lastRun: null,
        updatedAt: AT,
    }
    const run = {
        id: RUN,
        automationId: AUTOMATION,
        startedBy: {
            kind: 'runNow',
            membershipId: 'mem-1',
            by: { accountId: 'user_1', name: 'Ada' },
        },
        chainDepth: 0,
        dueAt: AT,
        ranAt: AT,
        result: 'onTime',
        skipReason: null,
        outcome: 'pending',
        actions: [],
        finishedAt: null,
    }
    const attention = [{ kind: 'schedulesPaused', since: null }]
    const stateFields = [
        {
            deviceId: LAMP,
            fields: [
                {
                    name: 'state',
                    observable: true,
                    settable: true,
                    value: { kind: 'enum', values: ['ON', 'OFF'] },
                },
            ],
        },
    ]
    const timezone = { timezone: 'Europe/London', next: null }
    const location = { latitude: 51.51, longitude: -0.13 }

    type Case = {
        call: (relay: RelayTransport) => Promise<unknown>
        sent: Record<string, unknown>
        reply: Record<string, unknown>
        result: unknown
    }
    const cases: Record<string, Case> = {
        listAutomations: {
            call: (relay) => relay.listAutomations(),
            sent: { type: 'listAutomations' },
            reply: { type: 'automations', automations: [summary] },
            result: [summary],
        },
        getAutomation: {
            call: (relay) => relay.getAutomation(AUTOMATION),
            sent: { type: 'getAutomation', automationId: AUTOMATION },
            reply: { type: 'automation', automation },
            result: automation,
        },
        createAutomation: {
            call: (relay) => relay.createAutomation(input),
            sent: { type: 'createAutomation', automation: input },
            reply: { type: 'automation', automation },
            result: automation,
        },
        updateAutomation: {
            call: (relay) => relay.updateAutomation(AUTOMATION, input),
            sent: {
                type: 'updateAutomation',
                automationId: AUTOMATION,
                automation: input,
            },
            reply: { type: 'automation', automation },
            result: automation,
        },
        deleteAutomation: {
            call: (relay) => relay.deleteAutomation(AUTOMATION),
            sent: { type: 'deleteAutomation', automationId: AUTOMATION },
            reply: { type: 'automationDeleted', automationId: AUTOMATION },
            result: undefined,
        },
        setAutomationEnabled: {
            call: (relay) => relay.setAutomationEnabled(AUTOMATION, false),
            sent: {
                type: 'setAutomationEnabled',
                automationId: AUTOMATION,
                enabled: false,
            },
            reply: { type: 'automation', automation },
            result: automation,
        },
        runAutomationNow: {
            call: (relay) => relay.runAutomationNow(AUTOMATION),
            sent: { type: 'runAutomationNow', automationId: AUTOMATION },
            reply: { type: 'automationRun', run },
            result: run,
        },
        listAutomationRuns: {
            call: (relay) =>
                relay.listAutomationRuns(AUTOMATION, {
                    cursor: 'c1',
                    limit: 5,
                }),
            sent: {
                type: 'listAutomationRuns',
                automationId: AUTOMATION,
                cursor: 'c1',
                limit: 5,
            },
            reply: {
                type: 'automationRuns',
                automationId: AUTOMATION,
                runs: [run],
                nextCursor: 'c2',
            },
            result: { runs: [run], nextCursor: 'c2' },
        },
        listDeviceStateFields: {
            call: (relay) => relay.listDeviceStateFields(),
            sent: { type: 'listDeviceStateFields' },
            reply: { type: 'deviceStateFields', devices: stateFields },
            result: stateFields,
        },
        getAutomationAttention: {
            call: (relay) => relay.getAutomationAttention(),
            sent: { type: 'getAutomationAttention' },
            reply: {
                type: 'automationAttention',
                items: attention,
                timezone: 'Europe/London',
            },
            result: { items: attention, timezone: 'Europe/London' },
        },
        getHomeTimezone: {
            call: (relay) => relay.getHomeTimezone(),
            sent: { type: 'getHomeTimezone' },
            reply: { type: 'homeTimezone', ...timezone },
            result: timezone,
        },
        setHomeTimezone: {
            call: (relay) => relay.setHomeTimezone('Europe/London'),
            sent: { type: 'setHomeTimezone', timezone: 'Europe/London' },
            reply: { type: 'homeTimezone', ...timezone },
            result: timezone,
        },
        getHomeLocation: {
            call: (relay) => relay.getHomeLocation(),
            sent: { type: 'getHomeLocation' },
            reply: { type: 'homeLocation', location },
            result: location,
        },
        setHomeLocation: {
            call: (relay) =>
                relay.setHomeLocation({
                    latitude: 51.50735,
                    longitude: -0.12776,
                }),
            sent: {
                type: 'setHomeLocation',
                latitude: 51.51,
                longitude: -0.13,
            },
            reply: { type: 'homeLocation', location },
            result: location,
        },
        clearHomeLocation: {
            call: (relay) => relay.clearHomeLocation(),
            sent: { type: 'clearHomeLocation' },
            reply: { type: 'homeLocation', location: null },
            result: undefined,
        },
    }

    for (const [name, { call, sent, reply, result }] of Object.entries(cases)) {
        it(`seals ${name} and reads its reply`, async () => {
            await withRelay(
                { answer: answering(reply) },
                async ({ mailbox, relay }) => {
                    assert.deepEqual(await call(relay), result)
                    assert.deepEqual(actions(mailbox), [sent])
                }
            )
        })
    }

    it('passes on a Controller refusal with its code and details', async () => {
        await withRelay(
            {
                answer: answering({
                    type: 'commandResult',
                    ok: false,
                    error: {
                        code: 'too_many_automations',
                        message: 'This Home has 200 Automations',
                        details: { limit: 200 },
                    },
                }),
            },
            async ({ relay }) => {
                await assert.rejects(relay.createAutomation(input), {
                    code: 'too_many_automations',
                    details: { limit: 200 },
                })
            }
        )
    })

    const writes = [
        'createAutomation',
        'updateAutomation',
        'deleteAutomation',
        'setAutomationEnabled',
        'runAutomationNow',
        'setHomeTimezone',
        'setHomeLocation',
        'clearHomeLocation',
    ]
    const reads = Object.keys(cases).filter((name) => !writes.includes(name))

    for (const name of writes) {
        it(`refuses ${name} while disconnected, so it never runs late`, async () => {
            const { mailbox, relay } = await relayWith({ connected: false })
            await assert.rejects(cases[name]?.call(relay) ?? Promise.reject(), {
                code: 'relay_disconnected',
            })
            assert.deepEqual(mailbox.wire, [])
        })
    }

    for (const name of reads) {
        it(`hands ${name} to Convex while disconnected, as a read`, async () => {
            const { relay } = await relayWith({
                connected: false,
                commandTimeoutMs: 20,
            })
            await assert.rejects(
                cases[name]?.call(relay) ?? Promise.reject(),
                (error: unknown) =>
                    error instanceof Error &&
                    /timed out/.test(error.message) &&
                    (error as { code?: string }).code !== 'relay_disconnected'
            )
        })
    }
})

describe('The Update window over the Relay', () => {
    const window = { start: '23:30', end: '01:00' }
    const answer = answering({ type: 'updateWindow', ...window })

    it('is read and set in sealed requests', async () => {
        await withRelay({ answer }, async ({ mailbox, relay }) => {
            assert.deepEqual(await relay.getUpdateWindow(), window)
            assert.deepEqual(await relay.setUpdateWindow(window), window)
            assert.deepEqual(actions(mailbox), [
                { type: 'getUpdateWindow' },
                { type: 'setUpdateWindow', ...window },
            ])
        })
    })

    it('is not set while disconnected, so the change never runs late', async () => {
        const { mailbox, relay } = await relayWith({ connected: false })
        await assert.rejects(relay.setUpdateWindow(window), {
            code: 'relay_disconnected',
        })
        assert.deepEqual(mailbox.wire, [])
    })
})
