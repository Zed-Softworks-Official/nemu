import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { ApiError } from '@nemu/protocol'
import { FakeSocketServer, type Message } from './fake-lan-socket.ts'
import { LanTransport } from './lan.ts'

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

function refusing(code: string, message: string) {
    return (request: Message): Message[] => [
        {
            type: 'commandResult',
            requestId: request.requestId,
            ok: false,
            error: { code, message },
        },
    ]
}

function hasCode(code: string, message: string) {
    return (error: unknown) =>
        error instanceof ApiError &&
        error.code === code &&
        error.message === message
}

describe('LanTransport WebSocket refusals', () => {
    it('rejects a refused History query with its code', async () => {
        core.answer = refusing('history_unavailable', 'History is rebuilding.')

        await assert.rejects(
            transport.queryHistory({
                scope: { type: 'home' },
                metric: 'power',
                start: '2026-11-30T00:00:00.000Z',
                end: '2026-11-30T01:00:00.000Z',
                resolution: 'five_minute',
                freshnessLimitMs: 60_000,
                maxPoints: 12,
            }),
            hasCode('history_unavailable', 'History is rebuilding.')
        )
    })

    it('rejects a refused Home meter read with its code', async () => {
        core.answer = refusing('forbidden', 'Only an Owner may do that.')

        await assert.rejects(
            transport.getHomeMeterDesignation(),
            hasCode('forbidden', 'Only an Owner may do that.')
        )
    })

    it('rejects a refused Home meter designation with its code', async () => {
        core.answer = refusing('forbidden', 'Only an Owner may do that.')

        await assert.rejects(
            transport.designateHomeMeter({
                powerCapabilityId: null,
                importedEnergyCapabilityId: null,
            }),
            hasCode('forbidden', 'Only an Owner may do that.')
        )
    })
})
