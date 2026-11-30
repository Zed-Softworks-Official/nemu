import assert from 'node:assert/strict'
import { deviceSchema } from '@nemu/protocol'
import { describe, it } from 'vitest'
import { presentDevice } from './device-presentation.ts'

const categoryOf = ({
    type,
    name,
    model,
}: {
    type: string
    name: string
    model?: string
}) =>
    presentDevice(
        deviceSchema.parse({ id: 'd1', name, type, model, online: true })
    ).category

describe('Device category', () => {
    it('comes from the Device type', () => {
        assert.equal(categoryOf({ type: 'light', name: 'Hall' }), 'light')
        assert.equal(
            categoryOf({ type: 'switch', name: 'Hall lamp' }),
            'outlet'
        )
        assert.equal(categoryOf({ type: 'strip', name: 'Desk' }), 'outlet')
        assert.equal(
            categoryOf({ type: 'climate', name: 'Bedroom' }),
            'climate'
        )
        assert.equal(
            categoryOf({ type: 'contact', name: 'Front door light' }),
            'sensor'
        )
        assert.equal(categoryOf({ type: 'occupancy', name: 'Hall' }), 'sensor')
        assert.equal(
            categoryOf({ type: 'sensor', name: 'Kitchen plug' }),
            'sensor'
        )
    })

    it('falls back to the name and model for Other', () => {
        assert.equal(categoryOf({ type: 'other', name: 'Desk lamp' }), 'light')
        assert.equal(
            categoryOf({ type: 'other', name: 'Hall', model: 'Smart plug' }),
            'outlet'
        )
        assert.equal(categoryOf({ type: 'other', name: 'Hall' }), 'sensor')
    })

    it('treats a Device type the dashboard does not know as Other', () => {
        assert.equal(
            categoryOf({ type: 'thermometer', name: 'Bedroom thermostat' }),
            'climate'
        )
    })
})
