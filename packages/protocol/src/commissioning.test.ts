import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { commissionRequestSchema } from './api.ts'
import {
    controllerReplySchema,
    controllerRequestSchema,
} from './controller-request.ts'

describe('Commissioning Controller requests', () => {
    for (const message of [
        { type: 'cancelMatterCommission' },
        { type: 'permitJoin', seconds: 180 },
        { type: 'permitJoin', seconds: 0 },
        {
            type: 'commissionMatter',
            code: '34970112332',
            wifiSsid: 'home',
            wifiPassword: 'pw',
        },
        { type: 'getMatterWifi' },
        { type: 'saveMatterWifi', wifiSsid: 'home', wifiPassword: 'pw' },
    ]) {
        it(`carries ${message.type} unchanged`, () => {
            const envelope = controllerRequestSchema.parse(message)
            assert.deepEqual(envelope, message)
        })
    }

    it('refuses a Matter commissioning without a pairing code', () => {
        assert.equal(
            controllerRequestSchema.safeParse({
                type: 'commissionMatter',
                code: ' ',
            }).success,
            false
        )
    })
})

describe('Commissioning outcomes', () => {
    for (const message of [
        { type: 'cancelMatterCommission', ok: true },
        { type: 'commissionMatter', ok: true },
        { type: 'permitJoin', ok: true, seconds: 180 },
        { type: 'matterWifi', configured: false },
        { type: 'matterWifi', configured: true, networkName: 'home' },
    ]) {
        it(`reads ${message.type} in the same shape as LAN`, () => {
            const envelope = controllerReplySchema.parse(message)
            assert.deepEqual(envelope, message)
        })
    }
})

describe('Matter commissioning requests over LAN', () => {
    it('need a pairing code', () => {
        assert.equal(
            commissionRequestSchema.parse({ code: ' 34970112332 ' }).code,
            '34970112332'
        )
        for (const request of [{}, { code: '' }, { code: '   ' }]) {
            assert.equal(
                commissionRequestSchema.safeParse(request).success,
                false
            )
        }
    })
})
