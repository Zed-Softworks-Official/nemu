import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { lanUpdateStatusSchema, updateStatusResponseSchema } from './api.ts'
import {
    controllerReplySchema,
    controllerRequestSchema,
    LOCAL_LINK_ONLY_REQUESTS,
} from './controller-request.ts'

function serialized(file: string): Record<string, unknown> {
    const path = new URL(`../../testdata/os-update/${file}`, import.meta.url)
    return JSON.parse(readFileSync(path, 'utf8'))
}

const release = {
    platformVersion: '0.4.10',
    channel: 'stable',
    newerReleaseAvailable: false,
    maintenanceMode: false,
    rollbackSnapshotAvailable: true,
    rollbackStuck: false,
}

describe('The operating system in Release status', () => {
    for (const [name, roles] of Object.entries(serialized('os-status.json'))) {
        it(`is read as Core writes it: ${name}`, () => {
            for (const os of Object.values(roles as object)) {
                const status = { ...release, os }
                assert.deepEqual(
                    updateStatusResponseSchema.parse(status),
                    status
                )
                for (const type of ['releaseStatus', 'localReleaseStatus']) {
                    const reply = { type, ...status }
                    assert.deepEqual(
                        'os' in controllerReplySchema.parse(reply),
                        true
                    )
                }
            }
        })
    }

    it('is absent when the host does not run Nemu OS', () => {
        assert.equal(updateStatusResponseSchema.parse(release).os, undefined)
    })

    it('keeps an OS update whose step or reason this client does not know', () => {
        const times = {
            startedAt: '2026-01-01T00:00:00Z',
            finishedAt: '2026-01-01T00:10:00Z',
        }
        const { os } = updateStatusResponseSchema.parse({
            ...release,
            os: {
                osVersion: '0.3.0',
                board: 'pi5',
                osRelease: { result: 'notChecked' },
                update: {
                    step: 'polishing',
                    stepProgress: { done: 1, total: 2 },
                    startedAt: times.startedAt,
                },
                lastUpdateResult: {
                    outcome: 'fellBack',
                    reason: { kind: 'tooWarm' },
                    ...times,
                },
                updateWindow: {
                    start: '03:00',
                    end: '05:00',
                    timezone: 'UTC',
                },
            },
        })
        assert.equal(os?.update?.step, 'unknown')
        assert.deepEqual(os?.lastUpdateResult, {
            outcome: 'fellBack',
            reason: undefined,
            ...times,
        })
    })
})

describe('The LAN Update status during an OS update', () => {
    for (const [step, body] of Object.entries(serialized('lan-status.json'))) {
        it(`is read as the Updater writes it: ${step}`, () => {
            assert.deepEqual(lanUpdateStatusSchema.parse(body), body)
        })
    }
})

describe('Installing the OS release now', () => {
    it('is asked for on a Local link or over the Relay', () => {
        const request = { type: 'installOsRelease' } as const
        assert.deepEqual(controllerRequestSchema.parse(request), request)
        assert.equal(LOCAL_LINK_ONLY_REQUESTS.has(request.type), false)
    })

    it('comes back as started', () => {
        const reply = { type: 'installOsRelease', started: true }
        assert.deepEqual(controllerReplySchema.parse(reply), reply)
    })
})
