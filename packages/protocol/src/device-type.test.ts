import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { deviceSchema, parseDeviceList } from './device.ts'

const lamp = { id: 'lamp', name: 'Lamp', type: 'light', online: true }

describe('Device type', () => {
    it('reads a Device type from the list as itself', () => {
        assert.equal(
            deviceSchema.parse({ ...lamp, type: 'occupancy' }).type,
            'occupancy'
        )
    })

    it('reads a Device type the client does not know as other', () => {
        const [device] = parseDeviceList([{ ...lamp, type: 'thermometer' }])
        assert.equal(device?.type, 'other')
        assert.equal(
            deviceSchema.parse({ ...lamp, type: 'Router' }).type,
            'other'
        )
    })
})
