import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import {
    controllerPushSchema,
    controllerReplySchema,
    controllerRequestSchema,
} from './controller-request.ts'
import { clientWsMessageSchema } from './events.ts'
import {
    loggedServiceSchema,
    serviceLogTailEventSchema,
} from './service-log.ts'

// The Log reader's `Service` and Core's `LoggedService` read the same file.
const LOGGED_SERVICES_URL = new URL(
    '../../testdata/service-log/logged-services.json',
    import.meta.url
)

describe('Logged services', () => {
    it('names the services the Log reader and Core name', () => {
        const names: unknown = JSON.parse(
            readFileSync(LOGGED_SERVICES_URL, 'utf8')
        )
        assert.deepEqual(loggedServiceSchema.options, names)
    })
})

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
            assert.deepEqual(controllerRequestSchema.parse(request), request)
        }
        for (const service of ['wifi', 'relayLink', 'convexLink']) {
            assert.equal(
                controllerRequestSchema.safeParse({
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
        assert.deepEqual(controllerReplySchema.parse(reply), reply)
    })
})

describe('Service log tail on the LAN WebSocket', () => {
    it('asks for a tail and its end as Core reads them', () => {
        for (const message of [
            {
                type: 'tailServiceLog',
                requestId: 'tail-1',
                service: 'zigbee',
                since: '2026-11-30T10:00:00Z',
            },
            { type: 'endServiceLogTail', requestId: 'tail-1' },
        ]) {
            assert.deepEqual(clientWsMessageSchema.parse(message), message)
        }
    })

    it('reads the snapshot, appended lines, and the end Core sends', () => {
        for (const event of [
            {
                type: 'serviceLogTailStarted',
                requestId: 'tail-1',
                lines: ['zigbee started'],
                truncated: true,
            },
            {
                type: 'serviceLogLine',
                requestId: 'tail-1',
                line: 'coordinator ready',
            },
            {
                type: 'serviceLogTailEnded',
                requestId: 'tail-1',
                reason: 'idle',
            },
        ]) {
            assert.deepEqual(serviceLogTailEventSchema.parse(event), event)
        }
    })
})

describe('Service log tail as Controller requests on a Local link', () => {
    it('asks for a tail by its sealed request and ends it by that requestId', () => {
        for (const message of [
            {
                type: 'tailServiceLog',
                service: 'zigbee',
                since: '2026-11-30T10:00:00Z',
            },
            { type: 'endServiceLogTail', requestId: 'tail-1' },
        ]) {
            assert.deepEqual(controllerRequestSchema.parse(message), message)
        }
    })

    it('answers with the snapshot, and with the end', () => {
        for (const reply of [
            {
                type: 'serviceLogTailStarted',
                requestId: 'tail-1',
                lines: ['zigbee started'],
                truncated: true,
            },
            {
                type: 'serviceLogTailEnded',
                requestId: 'tail-1',
                reason: 'closed',
            },
        ]) {
            assert.deepEqual(controllerReplySchema.parse(reply), reply)
        }
    })

    it('pushes each appended line and the end down the link', () => {
        for (const push of [
            {
                type: 'serviceLogLine',
                requestId: 'tail-1',
                line: 'coordinator ready',
            },
            {
                type: 'serviceLogTailEnded',
                requestId: 'tail-1',
                reason: 'closed',
            },
        ]) {
            assert.deepEqual(controllerPushSchema.parse(push), push)
        }
    })
})
