import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { relayReplyMessageSchema, relayRequestMessageSchema } from './relay.ts'

describe('Service log over Relay', () => {
    it('asks for a service that runs as a process, optionally since an instant', () => {
        for (const request of [
            { type: 'getServiceLog', service: 'logReader' },
            {
                type: 'getServiceLog',
                service: 'zigbee',
                since: '2026-11-30T10:00:00Z',
            },
        ]) {
            assert.deepEqual(relayRequestMessageSchema.parse(request), request)
        }
        for (const service of ['wifi', 'relayLink', 'convexLink']) {
            assert.equal(
                relayRequestMessageSchema.safeParse({
                    type: 'getServiceLog',
                    service,
                }).success,
                false,
                service
            )
        }
    })

    it('answers with the snapshot LAN returns', () => {
        const reply = {
            type: 'serviceLogSnapshot',
            lines: ['core started', 'device [redacted] joined'],
            truncated: true,
        }
        assert.deepEqual(relayReplyMessageSchema.parse(reply), reply)
    })
})
