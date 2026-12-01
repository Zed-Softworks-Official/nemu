import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { ApiError, type ServiceLogTailEndReason } from '@nemu/protocol'
import { FakeSocketServer } from './fake-lan-socket.ts'
import { LanTransport } from './lan.ts'
import type { ServiceLogTailListener } from './types.ts'

function watching() {
    const seen = {
        lines: [] as string[],
        ended: [] as ServiceLogTailEndReason[],
    }
    const listener: ServiceLogTailListener = {
        onLine: (line) => seen.lines.push(line),
        onEnd: (reason) => seen.ended.push(reason),
    }
    return { seen, listener }
}

async function until(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt++) {
        if (condition()) return
        await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.fail('condition never held')
}

let core: FakeSocketServer
let transport: LanTransport

beforeEach(async () => {
    core = new FakeSocketServer()
    transport = new LanTransport({
        baseUrl: await core.listen(),
        reconnectBaseMs: 60_000,
    })
    await transport.connect()
})

afterEach(() => {
    transport.disconnect()
    core.close()
})

const started = (requestId: unknown, lines: string[]) => ({
    type: 'serviceLogTailStarted',
    requestId,
    lines,
    truncated: false,
})

describe('LanTransport Service log tail', () => {
    it('starts with the snapshot, appends lines, and ends when closed', async () => {
        core.answer = (message) =>
            message.type === 'tailServiceLog'
                ? [started(message.requestId, ['core started'])]
                : []
        const { seen, listener } = watching()

        const tail = await transport.tailServiceLog(
            { service: 'core', since: '2026-11-30T10:00:00Z' },
            listener
        )
        const requestId = core.received[0]?.requestId
        core.send({ type: 'serviceLogLine', requestId, line: 'device joined' })
        await until(() => seen.lines.length === 1)
        tail.close()
        await until(() => core.received.length === 2)

        assert.deepEqual(tail.snapshot, {
            lines: ['core started'],
            truncated: false,
        })
        assert.deepEqual(seen, { lines: ['device joined'], ended: ['closed'] })
        assert.deepEqual(core.received, [
            {
                type: 'tailServiceLog',
                requestId,
                service: 'core',
                since: '2026-11-30T10:00:00Z',
            },
            { type: 'endServiceLogTail', requestId },
        ])
    })

    it('reports the end Core sends', async () => {
        core.answer = (message) =>
            message.type === 'tailServiceLog'
                ? [
                      started(message.requestId, []),
                      {
                          type: 'serviceLogTailEnded',
                          requestId: message.requestId,
                          reason: 'idle',
                      },
                  ]
                : []
        const { seen, listener } = watching()

        await transport.tailServiceLog({ service: 'matter' }, listener)
        await until(() => seen.ended.length === 1)

        assert.deepEqual(seen.ended, ['idle'])
    })

    it('ends with "LAN lost" when the WebSocket drops', async () => {
        core.answer = (message) =>
            message.type === 'tailServiceLog'
                ? [started(message.requestId, [])]
                : []
        const { seen, listener } = watching()
        await transport.tailServiceLog({ service: 'zigbee' }, listener)

        core.dropConnections()
        await until(() => seen.ended.length === 1)

        assert.deepEqual(seen, { lines: [], ended: ['lanLost'] })
    })

    it('rejects a refused tail with its code', async () => {
        core.answer = (message) => [
            {
                type: 'commandResult',
                requestId: message.requestId,
                ok: false,
                error: {
                    code: 'tail_limit_reached',
                    message: 'Close one first.',
                },
            },
        ]

        await assert.rejects(
            transport.tailServiceLog({ service: 'core' }, watching().listener),
            (error: unknown) =>
                error instanceof ApiError && error.code === 'tail_limit_reached'
        )
    })
})

describe('LanTransport Service log tail on a busy Controller', () => {
    it('waits for a slow snapshot longer than for a Command', async () => {
        transport.disconnect()
        core.close()
        core = new FakeSocketServer()
        transport = new LanTransport({
            baseUrl: await core.listen(),
            reconnectBaseMs: 60_000,
            commandTimeoutMs: 50,
        })
        await transport.connect()
        core.answer = () => []
        const { listener } = watching()

        const tail = transport.tailServiceLog({ service: 'core' }, listener)
        await until(() => core.received.length === 1)
        await new Promise((resolve) => setTimeout(resolve, 150))
        core.send(started(core.received[0]?.requestId, ['core started']))

        assert.deepEqual((await tail).snapshot, {
            lines: ['core started'],
            truncated: false,
        })
    })
})
