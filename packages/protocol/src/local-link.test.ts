import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
    linkClientMessageSchema,
    linkControllerMessageSchema,
} from './local-link.ts'

const route = {
    controllerId: 'nemu_00000000feedbeef',
    identityEpoch: 1,
    accessClientId: 'ac-1',
    requestId: 'request-1',
}
const header = { ...route, counter: 4, expiresAt: 1_900_000_000_000 }

describe('Messages on a Local link', () => {
    it('reads what a client sends: sealed requests, handshakes and keepalives', () => {
        for (const message of [
            {
                type: 'request',
                sealed: { header, enc: 'e', ciphertext: 'c', signature: 's' },
            },
            { type: 'handshake', message: { type: 'startPairing' } },
            { type: 'keepalive' },
        ]) {
            assert.deepEqual(linkClientMessageSchema.parse(message), message)
        }
    })

    it('reads what Core sends: sealed responses and pushes, and handshake replies', () => {
        for (const message of [
            {
                type: 'response',
                sealed: { header: route, ciphertext: 'c', signature: 's' },
            },
            {
                type: 'push',
                sealed: {
                    header: { ...route, counter: 2 },
                    ciphertext: 'c',
                    signature: 's',
                },
            },
            {
                type: 'handshake',
                message: {
                    type: 'approvalStatus',
                    state: 'pending',
                    expiresAt: '2026-12-01T10:00:00Z',
                },
            },
        ]) {
            assert.deepEqual(
                linkControllerMessageSchema.parse(message),
                message
            )
        }
    })

    it('refuses a request whose envelope is not sealed', () => {
        assert.equal(
            linkClientMessageSchema.safeParse({
                type: 'request',
                message: { type: 'getDevices' },
            }).success,
            false
        )
    })

    it('refuses a handshake carrying fields Core does not read', () => {
        assert.equal(
            linkClientMessageSchema.safeParse({
                type: 'handshake',
                message: { type: 'startPairing', userId: 'owner-1' },
            }).success,
            false
        )
    })
})
