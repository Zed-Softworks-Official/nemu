import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Reading } from '@nemu/protocol'
import {
    formatReading,
    formatReadingAge,
    formatSince,
    formatUsage,
    hasServiceLog,
    replacedNotice,
    serviceLabel,
    serviceStatusLabel,
    trustworthyTimeFact,
    zigbeeCoordinatorNote,
} from './system.ts'

const gib = 1024 ** 3

function reading(value: number | null, unit: Reading['unit']): Reading {
    return value === null
        ? { value, unit, level: 'unavailable' }
        : { value, unit, level: 'ok' }
}

describe('System reading formatting', () => {
    it('shows bytes in binary units with one decimal', () => {
        assert.equal(formatReading(reading(512, 'bytes')), '512 B')
        assert.equal(
            formatReading(reading(268 * 1024 ** 2, 'bytes')),
            '268.0 MB'
        )
        assert.equal(formatReading(reading(7 * gib, 'bytes')), '7.0 GB')
        assert.equal(
            formatReading(reading(1.5 * 1024 * gib, 'bytes')),
            '1.5 TB'
        )
    })

    it('shows percentages and temperatures to at most one decimal', () => {
        assert.equal(formatReading(reading(42, 'percent')), '42%')
        assert.equal(formatReading(reading(42.46, 'percent')), '42.5%')
        assert.equal(formatReading(reading(71.04, 'celsius')), '71 °C')
    })

    it('shows durations in whole minutes, hours, and days', () => {
        assert.equal(formatReading(reading(59, 'seconds')), 'under a minute')
        assert.equal(formatReading(reading(600, 'seconds')), '10 min')
        assert.equal(formatReading(reading(3600, 'seconds')), '1 h')
        assert.equal(formatReading(reading(7500, 'seconds')), '2 h 5 min')
        assert.equal(formatReading(reading(86_400, 'seconds')), '1 d')
        assert.equal(formatReading(reading(90_000, 'seconds')), '1 d 1 h')
    })

    it('shows nothing for a reading the Controller could not take', () => {
        assert.equal(formatReading(reading(null, 'celsius')), null)
    })

    it('shows usage against its total, or alone when the total is missing', () => {
        assert.equal(
            formatUsage(reading(7 * gib, 'bytes'), reading(8 * gib, 'bytes')),
            '7.0 GB of 8.0 GB'
        )
        assert.equal(
            formatUsage(reading(7 * gib, 'bytes'), reading(null, 'bytes')),
            '7.0 GB'
        )
        assert.equal(
            formatUsage(reading(null, 'bytes'), reading(8 * gib, 'bytes')),
            null
        )
    })

    it('shows how long a service has been in its state', () => {
        const now = Date.parse('2026-11-30T12:00:00.000Z')
        assert.equal(formatSince('2026-11-30T09:55:00.000Z', now), '2 h 5 min')
        assert.equal(
            formatSince('2026-11-30T12:00:30.000Z', now),
            'under a minute'
        )
    })

    it('gives the Archiver, the Restarter and Valkey a Service log, and the links none', () => {
        assert.equal(hasServiceLog('archiver'), true)
        assert.equal(hasServiceLog('restarter'), true)
        assert.equal(hasServiceLog('valkey'), true)
        assert.equal(hasServiceLog('relayLink'), false)
    })

    it('names the known services and spells out ones it does not know', () => {
        assert.equal(serviceLabel('mqttBroker'), 'MQTT broker')
        assert.equal(serviceLabel('convexLink'), 'Convex link')
        assert.equal(serviceLabel('archiver'), 'Archiver')
        assert.equal(serviceLabel('restarter'), 'Restarter')
        assert.equal(serviceLabel('threadBorderRouter'), 'Thread border router')
        assert.deepEqual(serviceStatusLabel, {
            up: 'Up',
            degraded: 'Degraded',
            down: 'Down',
        })
    })

    it('says how old the last readings are', () => {
        const now = Date.parse('2026-11-30T12:00:00.000Z')
        assert.equal(
            formatReadingAge(now - 30_000, now),
            'less than a minute ago'
        )
        assert.equal(formatReadingAge(now - 3 * 60_000, now), '3 min ago')
        assert.equal(formatReadingAge(now - 125 * 60_000, now), '2 h 5 min ago')
    })
})

describe('Trustworthy time', () => {
    it('says the clock is synchronized while it is trustworthy', () => {
        assert.deepEqual(trustworthyTimeFact(true), {
            value: 'Synchronized',
            level: 'ok',
            note: null,
        })
    })

    it('warns that time-based Automations are paused while it is not', () => {
        assert.deepEqual(trustworthyTimeFact(false), {
            value: 'Not synchronized',
            level: 'warning',
            note: 'Time-based Automations are paused until the Controller clock synchronizes.',
        })
    })
})

describe('The Zigbee coordinator', () => {
    const down = { service: 'zigbee', status: 'down' } as const

    it('says why Zigbee is down', () => {
        assert.equal(
            zigbeeCoordinatorNote(down, 'notFound'),
            'No Zigbee coordinator found. Plug it into the Controller and Nemu sets it up within a minute or two.'
        )
        assert.equal(
            zigbeeCoordinatorNote(down, 'found'),
            'The Zigbee coordinator is plugged in, but the Zigbee service is down.'
        )
        assert.equal(
            zigbeeCoordinatorNote(down, 'unclear'),
            'Nemu can’t tell which USB device is the Zigbee coordinator. Unplug them all, wait two minutes, then plug in only the coordinator.'
        )
    })

    it('says nothing while Zigbee is up, of another service, or when it was set by hand', () => {
        assert.equal(
            zigbeeCoordinatorNote({ ...down, status: 'up' }, 'notFound'),
            null
        )
        assert.equal(
            zigbeeCoordinatorNote({ ...down, service: 'matter' }, 'notFound'),
            null
        )
        assert.equal(zigbeeCoordinatorNote(down, null), null)
    })
})

describe('A replaced Controller', () => {
    it('says a restore put its Home on another Controller', () => {
        assert.equal(
            replacedNotice(true),
            'This Controller was replaced: its Home was restored onto another Controller, so it no longer reaches Nemu’s cloud.'
        )
    })

    it('says nothing otherwise', () => {
        assert.equal(replacedNotice(false), null)
    })
})
