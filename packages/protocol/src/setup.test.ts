import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { assignRoomRequestSchema, deleteRoomRequestSchema } from './api.ts'
import {
    controllerReplySchema,
    controllerRequestSchema,
} from './controller-request.ts'
import { deviceSchema } from './device.ts'

const lamp = {
    id: 'lamp',
    name: 'Lamp',
    type: 'light',
    online: true,
    roomId: 'den',
    componentRooms: { l2: 'hall' },
}

describe('Device and Room setup Controller requests', () => {
    for (const message of [
        { type: 'renameDevice', deviceId: 'lamp', name: 'Desk lamp' },
        { type: 'assignRoom', deviceId: 'lamp', roomId: 'den' },
        { type: 'assignRoom', deviceId: 'lamp', roomId: null },
        {
            type: 'assignRoom',
            deviceId: 'strip',
            componentId: 'l2',
            roomId: 'hall',
        },
        { type: 'removeDevice', deviceId: 'lamp' },
        { type: 'createRoom', name: 'Den' },
        { type: 'updateRoom', roomId: 'den', name: 'Study' },
        { type: 'deleteRoom', roomId: 'den', destinationRoomId: 'hall' },
        { type: 'deleteRoom', roomId: 'den', destinationRoomId: null },
        { type: 'getDevice', deviceId: 'lamp' },
        { type: 'patchDevice', deviceId: 'lamp', name: 'Desk lamp' },
        { type: 'patchDevice', deviceId: 'lamp', roomId: null },
        {
            type: 'patchDevice',
            deviceId: 'lamp',
            name: 'Desk lamp',
            roomId: 'den',
        },
        {
            type: 'patchOutlet',
            deviceId: 'strip',
            outletId: '2',
            name: 'Left',
        },
    ]) {
        it(`carries ${message.type} unchanged`, () => {
            const envelope = controllerRequestSchema.parse(message)
            assert.deepEqual(envelope, message)
        })
    }

    it('rejects a Room deletion without a destination', () => {
        assert.equal(
            controllerRequestSchema.safeParse({
                type: 'deleteRoom',
                roomId: 'den',
            }).success,
            false
        )
    })

    it('rejects a Device patch that changes nothing', () => {
        assert.equal(
            controllerRequestSchema.safeParse({
                type: 'patchDevice',
                deviceId: 'lamp',
            }).success,
            false
        )
    })

    it('rejects a rename without a name', () => {
        assert.equal(
            controllerRequestSchema.safeParse({
                type: 'renameDevice',
                deviceId: 'lamp',
                name: ' ',
            }).success,
            false
        )
    })
})

describe('Device and Room setup outcomes over Relay', () => {
    it('returns the updated Device in the same shape as LAN', () => {
        const parsed = controllerReplySchema.parse({
            type: 'device',
            device: lamp,
        })
        assert.equal(parsed.type, 'device')
        assert.deepEqual(
            parsed.type === 'device' && parsed.device,
            deviceSchema.parse(lamp)
        )
    })

    it('returns the created or renamed Room', () => {
        const parsed = controllerReplySchema.parse({
            type: 'room',
            room: { id: 'den', name: 'Den', sortOrder: 0 },
        })
        assert.deepEqual(parsed, {
            type: 'room',
            room: { id: 'den', name: 'Den', sortOrder: 0 },
        })
    })
})

describe('Device Component Rooms', () => {
    it('keeps Component Room assignments on a Device', () => {
        assert.deepEqual(deviceSchema.parse(lamp).componentRooms, {
            l2: 'hall',
        })
    })

    it('requires roomId to be explicit so a missing field never clears it', () => {
        assert.equal(
            assignRoomRequestSchema.safeParse({ deviceId: 'lamp' }).success,
            false
        )
        assert.deepEqual(
            assignRoomRequestSchema.parse({ deviceId: 'lamp', roomId: null }),
            { deviceId: 'lamp', roomId: null }
        )
    })
})

describe('Deleting a Room over LAN', () => {
    it('takes another Room or No Room as the destination', () => {
        assert.deepEqual(
            deleteRoomRequestSchema.parse({ destinationRoomId: 'hall' }),
            { destinationRoomId: 'hall' }
        )
        assert.deepEqual(
            deleteRoomRequestSchema.parse({ destinationRoomId: null }),
            { destinationRoomId: null }
        )
        assert.equal(deleteRoomRequestSchema.safeParse({}).success, false)
    })
})
