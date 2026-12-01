import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { LanSocket } from '@nemu/protocol'
import { FakeSocketServer } from './fake-lan-socket.ts'
import { LanTransport } from './lan.ts'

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
        reconnectBaseMs: 10,
    })
    await transport.connect()
})

afterEach(() => {
    transport.disconnect()
    core.close()
})

describe('LanTransport socket', () => {
    it('reports the socket dropping and reopening', async () => {
        const seen: LanSocket[] = []
        transport.subscribeSocket((socket) => seen.push(socket))

        core.dropConnections()
        await until(() => seen.length === 3)

        assert.deepEqual(seen, ['open', 'dropped', 'open'])
    })

    it('stays silent when the client closes the socket itself', async () => {
        const seen: LanSocket[] = []
        transport.subscribeSocket((socket) => seen.push(socket))

        transport.disconnect()
        await new Promise((resolve) => setTimeout(resolve, 50))

        assert.deepEqual(seen, ['open'])
    })
})
