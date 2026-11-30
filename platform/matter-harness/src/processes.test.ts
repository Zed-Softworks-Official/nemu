import assert from 'node:assert/strict'
import { createServer, type Socket } from 'node:net'
import { test } from 'node:test'
import { waitForBroker } from './processes.ts'

const CONNACK = Buffer.from([0x20, 0x02, 0x00, 0x00])

/**
 * Docker's userland proxy accepts on the published port before Mosquitto
 * listens in the container, then resets or closes each connection once the
 * client writes. This listener does the same, alternating the two, until
 * `readyAfterMs`, then answers CONNECT with CONNACK.
 */
async function proxiedBroker(readyAfterMs: number) {
    const startedAt = Date.now()
    let attempts = 0
    const sockets = new Set<Socket>()
    const server = createServer((socket) => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
        socket.on('error', () => {})
        const ready = Date.now() - startedAt >= readyAfterMs
        const attempt = attempts++
        socket.once('data', () => {
            if (ready) socket.write(CONNACK)
            else if (attempt % 2 === 0) socket.resetAndDestroy()
            else socket.end()
        })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(typeof address === 'object' && address)
    return {
        url: `mqtt://127.0.0.1:${address.port}`,
        close: async () => {
            for (const socket of sockets) socket.destroy()
            await new Promise((resolve) => server.close(resolve))
        },
    }
}

test('waitForBroker waits through resets until the broker answers CONNACK', async () => {
    const broker = await proxiedBroker(1_000)
    try {
        const startedAt = Date.now()
        await waitForBroker(broker.url, 10_000)
        assert.ok(Date.now() - startedAt >= 1_000)
    } finally {
        await broker.close()
    }
})

test('waitForBroker gives up when the broker never answers', async () => {
    const broker = await proxiedBroker(Number.POSITIVE_INFINITY)
    try {
        await assert.rejects(waitForBroker(broker.url, 1_000), /no MQTT broker/)
    } finally {
        await broker.close()
    }
})
