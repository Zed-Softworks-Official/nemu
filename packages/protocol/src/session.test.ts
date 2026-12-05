import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { sessionResponseSchema } from './api.ts'
import {
    controllerReplySchema,
    controllerRequestSchema,
} from './controller-request.ts'

describe('Role in the session (NEM-86)', () => {
    it('parses the session reply for Owners and Members', () => {
        for (const role of ['owner', 'member'] as const) {
            assert.deepEqual(
                sessionResponseSchema.parse({ role, features: [] }),
                { role, features: [] }
            )
        }
    })

    it('rejects a role the Controller never reports', () => {
        assert.equal(
            sessionResponseSchema.safeParse({ role: 'admin' }).success,
            false
        )
        assert.equal(sessionResponseSchema.safeParse({}).success, false)
    })

    it('sends getSession over Relay with no arguments', () => {
        const parsed = controllerRequestSchema.parse({ type: 'getSession' })
        assert.deepEqual(parsed, { type: 'getSession' })
    })

    it('answers over Relay with the same shape as LAN', () => {
        const parsed = controllerReplySchema.parse({
            type: 'session',
            role: 'member',
        })
        assert.deepEqual(parsed, {
            type: 'session',
            role: 'member',
            features: [],
        })
        const { type: _type, ...body } = parsed as {
            type: string
            role: string
        }
        assert.deepEqual(sessionResponseSchema.parse(body), {
            role: 'member',
            features: [],
        })
    })
})

describe('Controller features in the session (NEM-412)', () => {
    it('reads the features the Controller announces', () => {
        assert.deepEqual(
            sessionResponseSchema.parse({
                role: 'owner',
                features: ['automations'],
            }),
            { role: 'owner', features: ['automations'] }
        )
    })

    it('reads an older Controller that sends no features as none', () => {
        assert.deepEqual(sessionResponseSchema.parse({ role: 'owner' }), {
            role: 'owner',
            features: [],
        })
    })

    it('keeps a feature it does not know, so a newer Controller still parses', () => {
        assert.deepEqual(
            sessionResponseSchema.parse({
                role: 'member',
                features: ['automations', 'scenes'],
            }).features,
            ['automations', 'scenes']
        )
    })
})
