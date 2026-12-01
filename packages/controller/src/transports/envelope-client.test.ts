// The envelope client over a carrier other than the Relay: a fake Local
// link with a maximum message size, in front of the fake mailbox's
// sealing Controller.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ApiError } from '@nemu/protocol'
import { createMemoryRelayCounter } from '../relay-counter.ts'
import { EnvelopeClient } from './envelope-client.ts'
import { FakeCarrier, MESSAGE_TOO_LARGE_ERROR_CODE } from './fake-carrier.ts'
import {
    FAKE_HOME_ID,
    FAKE_RELAY_API,
    type FakeAnswer,
    FakeRelayMailbox,
} from './fake-relay-mailbox.ts'
import { RelayTransport } from './relay.ts'

const rooms = [{ id: 'living', name: 'Living Room', sortOrder: 1 }]

const answer: FakeAnswer = (message) => {
    switch (message.type) {
        case 'watchCapabilityChanges':
            return { type: 'capabilityWatchAck' }
        case 'getRooms':
            return { type: 'rooms', rooms }
        case 'createRoom':
            return { type: 'room', room: { id: 'den', name: message.name } }
        default:
            return undefined
    }
}

const timing = {
    pollIntervalMs: 1,
    commandTimeoutMs: 2_000,
    controllerProbeTimeoutMs: 2_000,
}

async function overFakeCarrier(maxMessageBytes = 4_096) {
    const controller = new FakeRelayMailbox({ answer })
    await controller.pair()
    const carrier = new FakeCarrier({ controller, maxMessageBytes })
    const client = new EnvelopeClient({
        carrier,
        controllerId: FAKE_HOME_ID,
        keyStore: controller.keyStore,
        counter: createMemoryRelayCounter(),
        ...timing,
    })
    return { controller, carrier, client }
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

describe('EnvelopeClient over a carrier with a size limit', () => {
    it('seals requests and opens signed replies and pushes', async () => {
        const { controller, carrier, client } = await overFakeCarrier()
        await client.connect()
        try {
            assert.equal(client.mode, 'lan')
            assert.deepEqual(await client.getRooms(), rooms)

            const events: unknown[] = []
            client.subscribeEvents((event) => events.push(event))
            const change = {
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
            await controller.push(change)
            await until(() => events.length > 0)
            assert.deepEqual(events, [change])

            const carried = JSON.stringify(carrier.sent)
            assert.equal(carried.includes('getRooms'), false)
            assert.equal(controller.wire.length, 0, 'nothing crossed Convex')
        } finally {
            client.disconnect()
        }
    })

    it('refuses a request over the size limit before the Controller sees it', async () => {
        const { controller, carrier, client } = await overFakeCarrier(2_048)
        await client.connect()
        try {
            const room = await client.createRoom({ name: 'Den' })
            assert.equal(room.name, 'Den')

            await assert.rejects(
                client.createRoom({ name: 'D'.repeat(4_096) }),
                (error: unknown) =>
                    error instanceof ApiError &&
                    error.code === MESSAGE_TOO_LARGE_ERROR_CODE
            )
            assert.deepEqual(
                controller.opened
                    .filter((m) => m.type === 'createRoom')
                    .map((m) => m.name),
                ['Den']
            )
            assert.equal(carrier.refused, 1)
        } finally {
            client.disconnect()
        }
    })
})

describe('An Access Client on two carriers', () => {
    it('takes every request counter from one sequence', async () => {
        const controller = new FakeRelayMailbox({ answer })
        await controller.pair()
        const local = new EnvelopeClient({
            carrier: new FakeCarrier({ controller, maxMessageBytes: 4_096 }),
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
