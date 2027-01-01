import assert from 'node:assert/strict'
import { it } from 'node:test'
import { sortRooms } from './rooms.ts'

it('orders Rooms as the Home does, then by name, unordered last', () => {
    const rooms = [
        { id: 'c', name: 'Attic' },
        { id: 'b', name: 'Den', sortOrder: 1 },
        { id: 'd', name: 'Bath' },
        { id: 'a', name: 'Cellar', sortOrder: 1 },
        { id: 'e', name: 'Yard', sortOrder: 0 },
    ]
    assert.deepEqual(
        sortRooms(rooms).map(({ name }) => name),
        ['Yard', 'Cellar', 'Den', 'Attic', 'Bath']
    )
})
