// Core's unauthenticated `identify` and the Updater's plain-HTTP status,
// the two reads left on the home network outside a Local link.

import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, it } from 'node:test'
import { ApiError } from '@nemu/protocol'
import { identifyController, readUpdaterStatusAt } from './discovery.ts'

let server: Server | undefined

afterEach(() => {
    server?.closeAllConnections()
    server?.close()
    server = undefined
})

async function serve(
    answer: (path: string) => { status: number; body: unknown }
): Promise<string> {
    const port = await listen(answer)
    return `http://127.0.0.1:${port}`
}

async function listen(
    answer: (path: string) => { status: number; body: unknown },
    host = '127.0.0.1'
): Promise<number> {
    server = createServer((req, res) => {
        const { status, body } = answer(req.url ?? '')
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
    })
    await new Promise<void>((resolve) => server?.listen(0, host, resolve))
    return (server.address() as AddressInfo).port
}

describe('identifyController', () => {
    it('reads who a Controller is, which names no hostname', async () => {
        const paths: string[] = []
        const baseUrl = await serve((path) => {
            paths.push(path)
            return {
                status: 200,
                body: {
                    registered: true,
                    controllerId: `nemu_${'a'.repeat(32)}`,
                    name: 'Lake House',
                },
            }
        })

        const identity = await identifyController(`${baseUrl}/`)

        assert.deepEqual(identity, {
            registered: true,
            controllerId: `nemu_${'a'.repeat(32)}`,
            name: 'Lake House',
        })
        assert.deepEqual(paths, ['/api/identify'])
    })

    it('fails as an http_error when Core refuses', async () => {
        const baseUrl = await serve(() => ({
            status: 404,
            body: { error: { code: 'not_found', message: 'Not Found' } },
        }))

        await assert.rejects(
            identifyController(baseUrl),
            (error: unknown) =>
                error instanceof ApiError &&
                error.code === 'http_error' &&
                error.status === 404
        )
    })

    it('fails as a network_error when nothing answers', async () => {
        await assert.rejects(
            identifyController('http://127.0.0.1:1', 1_000),
            (error: unknown) =>
                error instanceof ApiError && error.code === 'network_error'
        )
    })
})

describe('readUpdaterStatusAt', () => {
    it('reads the Update status the Updater serves at the host', async () => {
        const paths: string[] = []
        const status = {
            updating: true,
            kind: 'install',
            step: 'installing',
            stepProgress: { done: 2, total: 5 },
        }
        const port = await listen((path) => {
            paths.push(path)
            return { status: 200, body: status }
        })

        assert.deepEqual(
            await readUpdaterStatusAt('127.0.0.1', { port }),
            status
        )
        assert.deepEqual(paths, ['/'])
    })

    it('reads it at an IPv6 address', async () => {
        const status = {
            updating: true,
            kind: 'install',
            step: 'installing',
            stepProgress: { done: 2, total: 5 },
        }
        const port = await listen(() => ({ status: 200, body: status }), '::1')

        assert.deepEqual(await readUpdaterStatusAt('::1', { port }), status)
    })

    it('fails as a network_error when no Updater answers', async () => {
        await assert.rejects(
            readUpdaterStatusAt('127.0.0.1', { port: 1, timeoutMs: 1_000 }),
            (error: unknown) =>
                error instanceof ApiError && error.code === 'network_error'
        )
    })
})
