import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
    controllerReplySchema,
    controllerRequestSchema,
} from './controller-request.ts'
import { systemStatusSchema } from './system-status.ts'

const GIB = 1024 ** 3

const status = {
    identity: {
        platformVersion: '0.3.0',
        osVersion: '0.2.0',
        releaseChannel: 'stable',
        coreUptime: { value: 600, unit: 'seconds', level: 'ok' },
        hostUptime: { value: 3600, unit: 'seconds', level: 'ok' },
        controllerId: 'nemu_00000000feedbeef',
        hardware: { kind: 'model', name: 'Raspberry Pi 5 Model B Rev 1.0' },
    },
    host: {
        cpu: { value: 95, unit: 'percent', level: 'warning' },
        cpuTemperature: { value: null, unit: 'celsius', level: 'unavailable' },
        memoryUsed: { value: 2 * GIB, unit: 'bytes', level: 'ok' },
        memoryTotal: { value: 8 * GIB, unit: 'bytes', level: 'ok' },
    },
    storage: {
        diskTotal: { value: 1000 * GIB, unit: 'bytes', level: 'ok' },
        diskUsed: { value: 960 * GIB, unit: 'bytes', level: 'critical' },
        diskFree: { value: 40 * GIB, unit: 'bytes', level: 'critical' },
        databaseSize: { value: 12 * 1024 ** 2, unit: 'bytes', level: 'ok' },
        historyUsage: { value: 1024 ** 2, unit: 'bytes', level: 'ok' },
        historyBudget: { value: 2 * GIB, unit: 'bytes', level: 'ok' },
        freeSpaceFloor: { value: 150 * GIB, unit: 'bytes', level: 'ok' },
    },
    services: [
        {
            service: 'core',
            status: 'up',
            level: 'ok',
            since: '2026-11-30T12:00:00Z',
            restartable: false,
            latestRestart: null,
            gaveUp: false,
        },
        {
            service: 'zigbee',
            status: 'down',
            level: 'critical',
            since: '2026-11-30T12:05:00Z',
            restartable: true,
            latestRestart: {
                trigger: 'automatic',
                startedAt: '2026-11-30T12:10:00Z',
                outcome: 'failed',
                finishedAt: '2026-11-30T12:12:00Z',
            },
            gaveUp: true,
        },
    ],
    zigbeeCoordinator: 'notFound',
    trustworthyTime: false,
    replaced: true,
}

describe('System status', () => {
    it('reads the shape Core sends', () => {
        assert.deepEqual(systemStatusSchema.parse(status), status)
    })

    it('reads services from a Core that restarts none', () => {
        const [service] = systemStatusSchema.parse({
            ...status,
            services: [
                {
                    service: 'zigbee',
                    status: 'down',
                    level: 'critical',
                    since: '2026-11-30T12:05:00Z',
                },
            ],
        }).services

        assert.equal(service?.restartable, false)
        assert.equal(service?.latestRestart, null)
        assert.equal(service?.gaveUp, false)
    })

    it('knows nothing of the coordinator from a Core that sends none', () => {
        const { zigbeeCoordinator: _, ...older } = status

        assert.equal(systemStatusSchema.parse(older).zigbeeCoordinator, null)
    })

    it('knows no nemuOS version from a Core that sends none', () => {
        const { osVersion: _, ...identity } = status.identity

        assert.equal(
            systemStatusSchema.parse({ ...status, identity }).identity
                .osVersion,
            null
        )
    })

    it('refuses a reading that is unavailable yet carries a value', () => {
        const withZero = {
            ...status,
            host: {
                ...status.host,
                cpuTemperature: {
                    value: 0,
                    unit: 'celsius',
                    level: 'unavailable',
                },
            },
        }
        assert.equal(systemStatusSchema.safeParse(withZero).success, false)
    })

    it('refuses a service whose since is not an instant', () => {
        const withBadSince = {
            ...status,
            services: [{ ...status.services[0], since: 'yesterday' }],
        }
        assert.equal(systemStatusSchema.safeParse(withBadSince).success, false)
    })

    it('refuses a Release channel no Controller publishes', () => {
        const withUnknownChannel = {
            ...status,
            identity: { ...status.identity, releaseChannel: 'nightly' },
        }
        assert.equal(
            systemStatusSchema.safeParse(withUnknownChannel).success,
            false
        )
    })

    it('refuses a reading without a value that claims a level', () => {
        const withoutValue = {
            ...status,
            host: {
                ...status.host,
                cpu: { value: null, unit: 'percent', level: 'ok' },
            },
        }
        assert.equal(systemStatusSchema.safeParse(withoutValue).success, false)
    })

    it('reads an architecture when the host has no model', () => {
        const amd64 = {
            ...status,
            identity: {
                ...status.identity,
                hardware: { kind: 'architecture', name: 'x86_64' },
            },
        }
        assert.deepEqual(systemStatusSchema.parse(amd64), amd64)
    })

    it('is requested over Relay and answers with the same shape as LAN', () => {
        assert.equal(
            controllerRequestSchema.safeParse({ type: 'getSystemStatus' })
                .success,
            true
        )
        const parsed = controllerReplySchema.parse({
            type: 'systemStatus',
            ...status,
        })
        assert.deepEqual(parsed, { type: 'systemStatus', ...status })
    })
})
