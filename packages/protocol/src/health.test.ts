import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { healthResponseSchema } from './api.ts'

describe('Controller liveness probe', () => {
    it('keeps the public LAN probe shape', () => {
        assert.deepEqual(healthResponseSchema.parse({ status: 'ok' }), {
            status: 'ok',
        })
    })
})
