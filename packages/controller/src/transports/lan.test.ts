import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, describe, it } from 'node:test'
import { LanTransport } from './lan.ts'

type Received = { method: string; path: string; body: unknown }

const lamp = {
    id: 'lamp',
    name: 'Desk lamp',
    type: 'light',
    online: true,
    roomId: 'den',
}

let server: Server
let baseUrl: string
let received: Received[] = []
let reply: (request: Received) => { status: number; body?: unknown } = () => ({
    status: 200,
    body: lamp,
})

before(async () => {
    server = createServer((req, res) => {
        let raw = ''
        req.on('data', (chunk) => {
            raw += chunk
        })
        req.on('end', () => {
            const request = {
                method: req.method ?? '',
                path: req.url ?? '',
                body: raw ? JSON.parse(raw) : undefined,
            }
            received.push(request)
            const { status, body } = reply(request)
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(body === undefined ? '' : JSON.stringify(body))
        })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(() => {
    server.close()
})

beforeEach(() => {
    received = []
    reply = () => ({ status: 200, body: lamp })
})

function lan(): LanTransport {
    return new LanTransport({ baseUrl })
}

describe('LanTransport Device and Room setup', () => {
    it('renames a Device', async () => {
        assert.deepEqual(
            (await lan().renameDevice({ deviceId: 'lamp', name: 'Desk lamp' }))
                .name,
            'Desk lamp'
        )
        assert.deepEqual(received, [
            {
                method: 'PATCH',
                path: '/api/devices/lamp',
                body: { name: 'Desk lamp' },
            },
        ])
    })

    it('assigns a Device to a Room and clears it with null', async () => {
        await lan().assignRoom({ deviceId: 'lamp', roomId: 'den' })
        await lan().assignRoom({ deviceId: 'lamp', roomId: null })
        assert.deepEqual(
            received.map(({ path, body }) => ({ path, body })),
            [
                { path: '/api/devices/lamp', body: { roomId: 'den' } },
                { path: '/api/devices/lamp', body: { roomId: null } },
            ]
        )
    })

    it('assigns a Component to a Room', async () => {
        await lan().assignRoom({
            deviceId: 'strip',
            componentId: 'l 2',
            roomId: 'hall',
        })
        assert.deepEqual(received, [
            {
                method: 'PUT',
                path: '/api/devices/strip/components/l%202/room',
                body: { roomId: 'hall' },
            },
        ])
    })

    it('removes a Device', async () => {
        reply = () => ({ status: 204 })
        await lan().removeDevice('lamp')
        assert.deepEqual(
            received.map(({ method, path }) => ({ method, path })),
            [{ method: 'DELETE', path: '/api/devices/lamp' }]
        )
    })

    it('creates and renames a Room', async () => {
        reply = ({ body }) => ({
            status: 200,
            body: { id: 'den', name: (body as { name: string }).name },
        })
        assert.deepEqual(await lan().createRoom({ name: 'Den' }), {
            id: 'den',
            name: 'Den',
        })
        assert.deepEqual(
            await lan().renameRoom({ roomId: 'den', name: 'Study' }),
            { id: 'den', name: 'Study' }
        )
        assert.deepEqual(
            received.map(({ method, path, body }) => ({ method, path, body })),
            [
                { method: 'POST', path: '/api/rooms', body: { name: 'Den' } },
                {
                    method: 'PATCH',
                    path: '/api/rooms/den',
                    body: { name: 'Study' },
                },
            ]
        )
    })

    it('surfaces the Controller error code', async () => {
        reply = () => ({
            status: 403,
            body: {
                error: {
                    code: 'inactive_membership',
                    message: 'This Membership is not active',
                },
            },
        })
        await assert.rejects(
            lan().renameDevice({ deviceId: 'lamp', name: 'Lamp' }),
            { code: 'inactive_membership' }
        )
    })

    it('deletes a Room with its destination, or null for No Room', async () => {
        reply = () => ({ status: 204 })
        await lan().deleteRoom('den', 'hall')
        await lan().deleteRoom('den', null)
        assert.deepEqual(received, [
            {
                method: 'DELETE',
                path: '/api/rooms/den',
                body: { destinationRoomId: 'hall' },
            },
            {
                method: 'DELETE',
                path: '/api/rooms/den',
                body: { destinationRoomId: null },
            },
        ])
    })

    it('keeps the code of a refused Room deletion', async () => {
        reply = () => ({
            status: 404,
            body: {
                error: {
                    code: 'destination_not_found',
                    message: 'The destination Room no longer exists',
                },
            },
        })
        await assert.rejects(lan().deleteRoom('den', 'attic'), {
            code: 'destination_not_found',
        })
    })

    it('reports a Controller without the setup route as unsupported_action', async () => {
        reply = () => ({ status: 405 })
        await assert.rejects(
            lan().assignRoom({
                deviceId: 'strip',
                componentId: 'l2',
                roomId: 'hall',
            }),
            { code: 'unsupported_action' }
        )
    })
})

describe('LanTransport Access Client approvals', () => {
    const approval = {
        approvalId: 'apr 1',
        membershipId: 'mem_1',
        email: 'sam@example.com',
        label: 'Sam’s phone',
        createdAt: '2026-11-29T10:00:00Z',
        expiresAt: '2026-11-29T10:05:00Z',
        state: 'pending' as const,
    }

    it('lists the pending requests the caller may decide', async () => {
        reply = () => ({ status: 200, body: { approvals: [approval] } })
        assert.deepEqual(await lan().listAccessClientApprovals(), [approval])
        assert.deepEqual(received, [
            {
                method: 'GET',
                path: '/api/access-client-approvals',
                body: undefined,
            },
        ])
    })

    it('approves and denies a request, returning the decided request', async () => {
        reply = ({ body }) => ({
            status: 200,
            body: {
                approval: {
                    ...approval,
                    state:
                        (body as { decision: string }).decision === 'approve'
                            ? 'approved'
                            : 'denied',
                },
            },
        })
        assert.equal(
            (await lan().decideAccessClientApproval('apr 1', 'approve')).state,
            'approved'
        )
        assert.equal(
            (await lan().decideAccessClientApproval('apr 1', 'deny')).state,
            'denied'
        )
        assert.deepEqual(received, [
            {
                method: 'POST',
                path: '/api/access-client-approvals/apr%201',
                body: { decision: 'approve' },
            },
            {
                method: 'POST',
                path: '/api/access-client-approvals/apr%201',
                body: { decision: 'deny' },
            },
        ])
    })

    it('keeps the code of a request that is no longer pending', async () => {
        reply = () => ({
            status: 409,
            body: {
                error: {
                    code: 'approval_not_pending',
                    message: 'This request was already decided',
                },
            },
        })
        await assert.rejects(
            lan().decideAccessClientApproval('apr 1', 'approve'),
            { code: 'approval_not_pending' }
        )
    })
})
