import assert from 'node:assert/strict'
import { deviceSchema } from '@nemu/protocol'
import { describe, it } from 'vitest'
import { presentDevice } from './device-presentation.ts'

const categoryOf = (type: string, name = 'Device', model?: string) =>
    presentDevice(
        deviceSchema.parse({ id: 'd1', name, type, model, online: true })
    ).category

describe('Device category', () => {
    it('comes from the Device type', () => {
        assert.equal(categoryOf('light', 'Hall'), 'light')
        assert.equal(categoryOf('switch', 'Hall lamp'), 'outlet')
        assert.equal(categoryOf('strip', 'Desk'), 'outlet')
        assert.equal(categoryOf('climate', 'Bedroom'), 'climate')
        assert.equal(categoryOf('contact', 'Front door light'), 'sensor')
        assert.equal(categoryOf('occupancy', 'Hall'), 'sensor')
        assert.equal(categoryOf('sensor', 'Kitchen plug'), 'sensor')
    })

    it('falls back to the name and model for Other', () => {
        assert.equal(categoryOf('other', 'Desk lamp'), 'light')
        assert.equal(categoryOf('other', 'Hall', 'Smart plug'), 'outlet')
        assert.equal(categoryOf('other', 'Hall'), 'sensor')
    })

    it('treats a Device type the dashboard does not know as Other', () => {
        assert.equal(categoryOf('thermometer', 'Bedroom thermostat'), 'climate')
    })
})
