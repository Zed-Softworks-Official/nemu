import assert from 'node:assert/strict'
import { it } from 'node:test'
import { deviceTypeSchema } from '@nemu/protocol'
import { deviceKind, deviceKindLabel } from './device-kind.ts'

it('gives every Device type one kind', () => {
    assert.deepEqual(
        Object.fromEntries(
            deviceTypeSchema.options.map((type) => [type, deviceKind({ type })])
        ),
        {
            light: 'light',
            switch: 'outlet',
            strip: 'outlet',
            climate: 'climate',
            contact: 'sensor',
            occupancy: 'sensor',
            sensor: 'sensor',
            lock: 'other',
            cover: 'other',
            fan: 'other',
            other: 'other',
        }
    )
    for (const type of deviceTypeSchema.options) {
        assert.ok(deviceKindLabel[deviceKind({ type })])
    }
})
