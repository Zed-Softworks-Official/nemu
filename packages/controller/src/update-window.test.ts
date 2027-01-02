import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { ApiError, updateWindowErrorCode } from '@nemu/protocol'
import { ControllerConnection } from './connection.ts'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from './testing.ts'

const HOME = 'home-a'
const connections: ControllerConnection[] = []

afterEach(() => {
    for (const connection of connections.splice(0)) connection.stop()
})

async function connected(via: 'lan' | 'relay', role: 'owner' | 'member') {
    const controller = new FakeController({
        controllerId: HOME,
        acceptedAccessClients: ['client-a'],
        lanReachable: via === 'lan',
        role,
    })
    const connection = new ControllerConnection({
        controllerId: HOME,
        reprobeIntervalMs: 5,
        accessClientKeyStore: fakeAccessClientKeyStore({ [HOME]: 'client-a' }),
        connectors: fakeControllerConnectors(controller),
    })
    connections.push(connection)
    await connection.start()
    assert.equal(connection.getStatus().mode, via)
    return connection
}

const refusedWith = (code: string) => (error: unknown) =>
    error instanceof ApiError && error.code === code

for (const via of ['lan', 'relay'] as const) {
    describe(`The Update window over ${via}`, () => {
        it('is 03:00 to 05:00 until an Owner sets another', async () => {
            const connection = await connected(via, 'owner')
            assert.deepEqual(await connection.getUpdateWindow(), {
                start: '03:00',
                end: '05:00',
            })

            const window = { start: '23:30', end: '01:00' }
            assert.deepEqual(await connection.setUpdateWindow(window), window)

            assert.deepEqual(await connection.getUpdateWindow(), window)
        })

        it('is refused with the reason when it cannot be used', async () => {
            const connection = await connected(via, 'owner')
            for (const [start, end, code] of [
                ['3 am', '05:00', updateWindowErrorCode.invalidTime],
                ['03:00', '03:59', updateWindowErrorCode.tooShort],
                ['03:00', '03:00', updateWindowErrorCode.tooShort],
            ] as const) {
                await assert.rejects(
                    connection.setUpdateWindow({ start, end }),
                    refusedWith(code)
                )
            }
        })

        it('is read but not set by a Member', async () => {
            const connection = await connected(via, 'member')
            await connection.getUpdateWindow()
            await assert.rejects(
                connection.setUpdateWindow({ start: '01:00', end: '02:00' }),
                refusedWith(updateWindowErrorCode.ownerRequired)
            )
        })
    })
}
