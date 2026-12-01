import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { healthTrendSchema } from './health-trend.ts'
import { relayReplyMessageSchema, relayRequestMessageSchema } from './relay.ts'

const first = {
    at: '2026-11-30T12:00:00Z',
    cpuPercent: null,
    cpuTemperatureCelsius: 48.5,
    memoryUsedBytes: 2 * 1024 ** 3,
    diskUsedBytes: null,
}

const trend = {
    samples: [
        first,
        {
            at: '2026-11-30T12:01:00Z',
            cpuPercent: 40,
            cpuTemperatureCelsius: 49,
            memoryUsedBytes: 3 * 1024 ** 3,
            diskUsedBytes: 120 * 1024 ** 3,
        },
    ],
    events: [
        { service: 'mqttBroker', status: 'down', at: '2026-11-30T12:00:00Z' },
        { service: 'mqttBroker', status: 'up', at: '2026-11-30T12:00:30Z' },
    ],
}

describe('Health trend', () => {
    it('reads samples with unavailable readings as null, never 0', () => {
        assert.deepEqual(healthTrendSchema.parse(trend), trend)
    })

    it('refuses a sample missing a reading', () => {
        const { diskUsedBytes: _, ...partial } = first
        assert.throws(() =>
            healthTrendSchema.parse({ ...trend, samples: [partial] })
        )
    })

    it('refuses an event with an unknown status', () => {
        assert.throws(() =>
            healthTrendSchema.parse({
                ...trend,
                events: [{ service: 'core', status: 'sleepy', at: 'x' }],
            })
        )
    })

    it('travels over the Relay with and without since', () => {
        assert.deepEqual(
            relayRequestMessageSchema.parse({ type: 'getHealthTrend' }),
            { type: 'getHealthTrend' }
        )
        const since = { type: 'getHealthTrend', since: '2026-11-30T12:00:00Z' }
        assert.deepEqual(relayRequestMessageSchema.parse(since), since)
        const reply = { type: 'healthTrend', ...trend }
        assert.deepEqual(relayReplyMessageSchema.parse(reply), reply)
    })
})
