import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { lanUpdateStatusSchema, updateStatusResponseSchema } from './api.ts'

describe('update status response', () => {
    it('keeps the current release status payload', () => {
        const parsed = updateStatusResponseSchema.parse({
            platformVersion: '0.4.10',
            channel: 'canary',
            newerReleaseAvailable: true,
            maintenanceMode: true,
            rollbackSnapshotAvailable: true,
            rollbackStuck: false,
        })
        assert.deepEqual(parsed, {
            platformVersion: '0.4.10',
            channel: 'canary',
            newerReleaseAvailable: true,
            maintenanceMode: true,
            rollbackSnapshotAvailable: true,
            rollbackStuck: false,
        })
    })

    it('keeps the available Release and its notes', () => {
        const base = {
            platformVersion: '0.4.10',
            channel: 'stable',
            newerReleaseAvailable: true,
            maintenanceMode: false,
            rollbackSnapshotAvailable: false,
            rollbackStuck: false,
        }
        for (const availableRelease of [
            { platformVersion: '0.4.11', releaseNotes: '- Faster pairing' },
            { platformVersion: '0.4.11', releaseNotes: null },
            null,
        ]) {
            const status = { ...base, availableRelease }
            assert.deepEqual(updateStatusResponseSchema.parse(status), status)
        }
    })

    it('maps a legacy LAN payload onto the current release status', () => {
        const parsed = updateStatusResponseSchema.parse({
            currentVersion: '0.2.2',
            updateAvailable: true,
            image: 'ghcr.io/zed-softworks-official/nemu-core',
        })
        assert.equal(parsed.platformVersion, '0.2.2')
        assert.equal(parsed.channel, 'stable')
        assert.equal(parsed.newerReleaseAvailable, true)
        assert.equal(parsed.maintenanceMode, false)
        assert.equal(parsed.rollbackSnapshotAvailable, false)
        assert.equal(parsed.rollbackStuck, false)
    })

    it('preserves a legacy updateAvailable of false', () => {
        const parsed = updateStatusResponseSchema.parse({
            currentVersion: '0.2.2',
            updateAvailable: false,
        })
        assert.equal(parsed.newerReleaseAvailable, false)
        assert.equal(parsed.maintenanceMode, false)
        assert.equal(parsed.rollbackSnapshotAvailable, false)
        assert.equal(parsed.rollbackStuck, false)
    })
})

describe('the Update in Release status', () => {
    const idle = {
        platformVersion: '0.4.9',
        channel: 'stable',
        newerReleaseAvailable: false,
        maintenanceMode: false,
        rollbackSnapshotAvailable: true,
        rollbackStuck: false,
    } as const

    it('keeps an Owner’s Update with its versions and reason', () => {
        const status = {
            ...idle,
            maintenanceMode: true,
            update: {
                kind: 'rollback',
                steps: ['rollingBack', 'checkingHealth'],
                step: 'rollingBack',
                stepProgress: { done: 40, total: 100 },
                stuck: false,
                targetPlatformVersion: '0.4.9',
                previousPlatformVersion: '0.4.10',
                reason: 'healthCheckFailed',
            },
            lastUpdateResult: {
                outcome: 'rolledBack',
                reason: 'recreateFailed',
            },
        }
        assert.deepEqual(updateStatusResponseSchema.parse(status), status)
    })

    it('keeps a Member’s Update, which has no versions or reason', () => {
        const status = {
            ...idle,
            maintenanceMode: true,
            update: {
                kind: 'install',
                steps: ['preparing', 'installing', 'checkingHealth'],
                step: 'checkingHealth',
                stepProgress: { done: 12, total: 60 },
                stuck: false,
            },
            lastUpdateResult: { outcome: 'installed' },
        }
        assert.deepEqual(updateStatusResponseSchema.parse(status), status)
    })

    it('keeps every Update result outcome', () => {
        for (const lastUpdateResult of [
            { outcome: 'installed', platformVersion: '0.4.10' },
            { outcome: 'rolledBack', reason: 'ownerRequested' },
            { outcome: 'rolledBack', reason: 'snapshotFailed' },
            { outcome: 'rolledBack', reason: 'commitFailed' },
            { outcome: 'rollbackStuck' },
        ]) {
            const status = { ...idle, lastUpdateResult }
            assert.deepEqual(updateStatusResponseSchema.parse(status), status)
        }
    })

    it('accepts a Controller that predates the Update fields', () => {
        const parsed = updateStatusResponseSchema.parse(idle)
        assert.equal(parsed.update, undefined)
        assert.equal(parsed.lastUpdateResult, undefined)
    })

    it('treats an Update it cannot read as unknown', () => {
        const parsed = updateStatusResponseSchema.parse({
            ...idle,
            update: { kind: 'sideways' },
            lastUpdateResult: { outcome: 'exploded' },
        })
        assert.equal(parsed.platformVersion, '0.4.9')
        assert.equal(parsed.update, undefined)
        assert.equal(parsed.lastUpdateResult, undefined)
    })

    it('drops only a reason this client does not know', () => {
        const update = {
            kind: 'rollback',
            steps: ['rollingBack', 'checkingHealth'],
            step: 'rollingBack',
            stepProgress: { done: 3, total: 9 },
            stuck: false,
            targetPlatformVersion: '0.4.9',
            previousPlatformVersion: '0.4.10',
        } as const
        const parsed = updateStatusResponseSchema.parse({
            ...idle,
            maintenanceMode: true,
            update: { ...update, reason: 'solarFlare' },
            lastUpdateResult: { outcome: 'rolledBack', reason: 'solarFlare' },
        })
        assert.deepEqual(parsed.update, { ...update, reason: undefined })
        assert.deepEqual(parsed.lastUpdateResult, {
            outcome: 'rolledBack',
            reason: undefined,
        })
    })
})

describe('the LAN Update status body', () => {
    it('reports the running Update’s kind, step and progress', () => {
        const body = {
            updating: true,
            kind: 'install',
            step: 'installing',
            stepProgress: { done: 2, total: 5 },
        }
        assert.deepEqual(lanUpdateStatusSchema.parse(body), body)
    })

    it('reports no Update with null fields', () => {
        const body = {
            updating: false,
            kind: null,
            step: null,
            stepProgress: null,
        }
        assert.deepEqual(lanUpdateStatusSchema.parse(body), body)
    })

    it('drops anything beyond the four fields', () => {
        const parsed = lanUpdateStatusSchema.parse({
            updating: true,
            kind: 'rollback',
            step: 'rollingBack',
            stepProgress: { done: 1, total: 9 },
            targetPlatformVersion: '0.4.10',
        })
        assert.equal('targetPlatformVersion' in parsed, false)
    })

    it('refuses a running Update without its step', () => {
        assert.equal(
            lanUpdateStatusSchema.safeParse({
                updating: true,
                kind: null,
                step: null,
                stepProgress: null,
            }).success,
            false
        )
    })
})
