// The envelope client over a carrier other than the Relay: a fake Local
// link with a maximum message size, in front of the fake mailbox's
// sealing Controller.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ApiError, NOT_CONNECTED_ERROR_CODE } from '@nemu/protocol'
import { createMemoryRelayCounter } from '../relay-counter.ts'
import { EnvelopeClient } from './envelope-client.ts'
import { FakeLinkController } from './fake-local-link.ts'
import {
    FAKE_HOME_ID,
    FAKE_RELAY_API,
    type FakeAnswer,
    FakeRelayMailbox,
} from './fake-relay-mailbox.ts'
import { MAX_FRAME_BYTES } from './link-frames.ts'
import { dataChannelPipe } from './link-pipes.ts'
import { LocalLink, LocalLinkCarrier } from './local-link.ts'
import { RelayTransport } from './relay.ts'

const rooms = [{ id: 'living', name: 'Living Room', sortOrder: 1 }]

const answer: FakeAnswer = (message, header) => {
    switch (message.type) {
        case 'watchCapabilityChanges':
            return { type: 'capabilityWatchAck' }
        case 'getRooms':
            return { type: 'rooms', rooms }
        case 'listMembers':
            return { type: 'members', members: manyMembers }
        case 'commissionMatter':
            return { type: 'commissionMatter', ok: true }
        case 'createRoom':
            return { type: 'room', room: { id: 'den', name: message.name } }
        case 'tailServiceLog':
            return {
                type: 'serviceLogTailStarted',
                requestId: header.requestId,
                lines: ['core started'],
                truncated: false,
            }
        case 'endServiceLogTail':
            return {
                type: 'serviceLogTailEnded',
                requestId: message.requestId,
                reason: 'closed',
            }
        default:
            return undefined
    }
}

const manyMembers = Array.from({ length: 1_500 }, (_, index) => ({
    id: `member-${index}`,
    userId: null,
    email: `member-${index}@example.com`,
    displayName: null,
    role: 'member',
    status: 'active',
    createdAt: '2026-10-09T18:00:00.000Z',
}))

const CHANGE = {
    type: 'capabilityChange',
    epoch: '2b7e1c4a-8f3d-4a6b-9c1e-5d8a7b6c4e32',
    revision: 5,
    state: {
        capabilityId: '6f1d7c6a-6a2e-4d0a-9c3e-3d6c1b9a4e21',
        device: { protocol: 'matter', externalId: 'plug-1' },
        physicalScope: { kind: 'device' },
        kind: 'power',
        value: {
            value: 1500,
            scale: 3,
            constraintRevisionId: 'limits-1',
        },
        availability: { status: 'available' },
        observedAt: '2026-10-09T18:00:00.000Z',
        receivedAt: '2026-10-09T18:00:01.000Z',
        revision: 5,
    },
}

const timing = {
    pollIntervalMs: 1,
    commandTimeoutMs: 2_000,
    controllerProbeTimeoutMs: 2_000,
}

async function overLocalLink(
    options: {
        maxMessageBytes?: number
        pollIntervalMs?: number
        keepaliveMs?: number
        commandTimeoutMs?: number
    } = {}
) {
    const controller = new FakeRelayMailbox({ answer })
    await controller.pair()
    const core = new FakeLinkController({
        envelopes: controller,
        maxMessageBytes: options.maxMessageBytes,
    })
    const client = new EnvelopeClient({
        carrier: new LocalLinkCarrier(
            async () =>
                new LocalLink(dataChannelPipe(core.connect()), {
                    keepaliveMs: options.keepaliveMs,
                })
        ),
        controllerId: FAKE_HOME_ID,
        keyStore: controller.keyStore,
        counter: createMemoryRelayCounter(),
        ...timing,
        pollIntervalMs: options.pollIntervalMs ?? timing.pollIntervalMs,
        commandTimeoutMs: options.commandTimeoutMs ?? timing.commandTimeoutMs,
    })
    return { controller, core, client }
}

async function until(condition: () => boolean, timeoutMs = 1_000) {
    const started = Date.now()
    while (!condition()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error('condition not met in time')
        }
        await new Promise((resolve) => setTimeout(resolve, 1))
    }
}

describe('EnvelopeClient over a Local link', () => {
    it('seals requests and opens signed replies and pushes', async () => {
        const { controller, core, client } = await overLocalLink()
        await client.connect()
        try {
            assert.equal(client.mode, 'lan')
            assert.deepEqual(await client.getRooms(), rooms)

            const events: unknown[] = []
            client.subscribeEvents((event) => events.push(event))
            const change = CHANGE
            await controller.push(change)
            await until(() => events.length > 0)
            assert.deepEqual(events, [change])

            const carried = JSON.stringify(core.received)
            assert.equal(carried.includes('getRooms'), false)
            assert.equal(controller.wire.length, 0, 'nothing crossed Convex')
        } finally {
            client.disconnect()
        }
    })

    it('carries a reply larger than one data-channel message in frames', async () => {
        const { core, client } = await overLocalLink({
            maxMessageBytes: MAX_FRAME_BYTES,
        })
        await client.connect()
        try {
            const members = await client.getMembers()

            assert.equal(members.length, manyMembers.length)
            const coreEnd = core.channels[0]?.peer
            assert.ok((coreEnd?.largest ?? 0) <= MAX_FRAME_BYTES)
            assert.equal(coreEnd?.refused, 0)
        } finally {
            client.disconnect()
        }
    })

    it('reads a reply as soon as it arrives, without waiting to poll', async () => {
        const { client } = await overLocalLink({ pollIntervalMs: 60_000 })
        const started = Date.now()
        await client.connect()
        try {
            assert.deepEqual(await client.getRooms(), rooms)
            assert.ok(Date.now() - started < 5_000)
        } finally {
            client.disconnect()
        }
    })

    it('says a request on the link timed out on the Local link, not the Relay', async () => {
        const { controller, client } = await overLocalLink({
            commandTimeoutMs: 100,
        })
        controller.answer = (message) =>
            message.type === 'watchCapabilityChanges'
                ? { type: 'capabilityWatchAck' }
                : undefined
        await client.connect()
        try {
            await assert.rejects(client.getRooms(), {
                message: 'Local link command timed out',
            })
        } finally {
            client.disconnect()
        }
    })

    it('fails a request in flight at once when Core closes the link', async () => {
        const { controller, core, client } = await overLocalLink()
        controller.answer = (message) =>
            message.type === 'watchCapabilityChanges'
                ? { type: 'capabilityWatchAck' }
                : undefined
        await client.connect()
        let closed = 0
        client.onClosed(() => {
            closed += 1
        })
        const pending = client.getRooms()
        await until(() => controller.pendingRequestIds().length > 0)

        core.closeLinks()

        await assert.rejects(
            pending,
            (error: unknown) =>
                error instanceof ApiError &&
                error.code === NOT_CONNECTED_ERROR_CODE
        )
        assert.equal(closed, 1)
        client.disconnect()
    })

    it('keeps an idle link open with keepalives', async () => {
        const { core, client } = await overLocalLink({ keepaliveMs: 5 })
        await client.connect()
        try {
            await until(() =>
                core.received.some((message) => message.type === 'keepalive')
            )
        } finally {
            client.disconnect()
        }
    })

    it('commissions Matter, which only a Local link may carry', async () => {
        const { client } = await overLocalLink()
        await client.connect()
        try {
            assert.deepEqual(
                await client.commissionMatter({
                    code: 'MT:Y.K9042C00KA0648G00',
                }),
                { ok: true }
            )
        } finally {
            client.disconnect()
        }
    })
})

describe('A Service log tail over a Local link', () => {
    function watching() {
        const seen = { lines: [] as string[], ended: [] as string[] }
        return {
            seen,
            listener: {
                onLine: (line: string) => seen.lines.push(line),
                onEnd: (reason: string) => seen.ended.push(reason),
            },
        }
    }

    it('starts with the snapshot, then hears each line Core pushes until closed', async () => {
        const { controller, client } = await overLocalLink()
        await client.connect()
        try {
            const { seen, listener } = watching()
            const tail = await client.tailServiceLog(
                { service: 'core' },
                listener
            )
            const [requestId] = [...controller.tails.keys()]
            assert.ok(requestId)

            await controller.pushTail(requestId, {
                type: 'serviceLogLine',
                requestId,
                line: 'coordinator ready',
            })
            await until(() => seen.lines.length > 0)
            tail.close()
            await until(() => controller.tails.size === 0)

            assert.deepEqual(tail.snapshot, {
                lines: ['core started'],
                truncated: false,
            })
            assert.deepEqual(seen, {
                lines: ['coordinator ready'],
                ended: ['closed'],
            })
        } finally {
            client.disconnect()
        }
    })

    it('ends with the reason Core pushes when the log ends', async () => {
        const { controller, client } = await overLocalLink()
        await client.connect()
        try {
            const { seen, listener } = watching()
            await client.tailServiceLog({ service: 'zigbee' }, listener)
            const [requestId] = [...controller.tails.keys()]
            assert.ok(requestId)

            await controller.pushTail(requestId, {
                type: 'serviceLogTailEnded',
                requestId,
                reason: 'idle',
            })
            await until(() => seen.ended.length > 0)

            assert.deepEqual(seen, { lines: [], ended: ['idle'] })
        } finally {
            client.disconnect()
        }
    })

    it('ends with "LAN lost" when Core closes the link', async () => {
        const { core, client } = await overLocalLink()
        await client.connect()
        const { seen, listener } = watching()
        await client.tailServiceLog({ service: 'core' }, listener)

        core.closeLinks()
        await until(() => seen.ended.length > 0)

        assert.deepEqual(seen, { lines: [], ended: ['lanLost'] })
        client.disconnect()
    })
})

describe('An Access Client on two carriers', () => {
    it('takes every request counter from one sequence', async () => {
        const controller = new FakeRelayMailbox({ answer })
        await controller.pair()
        const local = new EnvelopeClient({
            carrier: new LocalLinkCarrier(
                async () =>
                    new LocalLink(
                        dataChannelPipe(
                            new FakeLinkController({
                                envelopes: controller,
                            }).connect()
                        )
                    )
            ),
            controllerId: FAKE_HOME_ID,
            keyStore: controller.keyStore,
            ...timing,
        })
        const relay = new RelayTransport({
            convex: controller.convex,
            api: FAKE_RELAY_API,
            controllerId: FAKE_HOME_ID,
            keyStore: controller.keyStore,
            ...timing,
        })
        await local.connect()
        await relay.connect()
        try {
            for (let i = 0; i < 3; i++) {
                await local.getRooms()
                await relay.getRooms()
            }
            // A counter reused across carriers would be refused as a replay
            // and sent again: one open per request means none was.
            assert.equal(controller.refusals, 0)
            assert.equal(
                controller.opened.filter((m) => m.type === 'getRooms').length,
                6
            )
        } finally {
            local.disconnect()
            relay.disconnect()
        }
    })
})
