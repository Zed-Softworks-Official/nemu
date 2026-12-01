import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    controllerReplySchema,
    controllerRequestSchema,
} from './controller-request.ts'
import { healthTrendSchema } from './health-trend.ts'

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

    it('refuses a sample or an event whose time is not an instant', () => {
        const badSample = {
            ...trend,
            samples: [{ ...trend.samples[0], at: 'now' }],
        }
        const badEvent = {
            ...trend,
            events: [{ ...trend.events[0], at: 'now' }],
        }
        assert.equal(healthTrendSchema.safeParse(badSample).success, false)
        assert.equal(healthTrendSchema.safeParse(badEvent).success, false)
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
            controllerRequestSchema.parse({ type: 'getHealthTrend' }),
            { type: 'getHealthTrend' }
        )
        const since = { type: 'getHealthTrend', since: '2026-11-30T12:00:00Z' }
        assert.deepEqual(controllerRequestSchema.parse(since), since)
        const reply = { type: 'healthTrend', ...trend, more: true }
        assert.deepEqual(controllerReplySchema.parse(reply), reply)
    })
})
