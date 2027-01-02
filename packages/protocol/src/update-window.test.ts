import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
    controllerReplySchema,
    controllerRequestSchema,
    LOCAL_LINK_ONLY_REQUESTS,
} from './controller-request.ts'

const window = { start: '23:30', end: '01:00' }

describe('The Update window', () => {
    it('is read and set on a Local link or over the Relay', () => {
        for (const request of [
            { type: 'getUpdateWindow' },
            { type: 'setUpdateWindow', ...window },
        ] as const) {
            assert.deepEqual(controllerRequestSchema.parse(request), request)
            assert.equal(LOCAL_LINK_ONLY_REQUESTS.has(request.type), false)
        }
    })

    it('is not set without both of its times', () => {
        for (const field of ['start', 'end']) {
            const request = { type: 'setUpdateWindow', ...window }
            assert.equal(
                controllerRequestSchema.safeParse({
                    ...request,
                    [field]: undefined,
                }).success,
                false,
                field
            )
        }
    })

    it('comes back with its start and end', () => {
        const reply = { type: 'updateWindow', ...window }
        assert.deepEqual(controllerReplySchema.parse(reply), reply)
    })
})
