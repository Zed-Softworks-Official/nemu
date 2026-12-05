import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SessionResponse } from '@nemu/protocol'
import { SharedSession } from './shared-session.ts'

const OWNER: SessionResponse = { role: 'owner', features: ['automations'] }

/** A session read the test answers, counting each one. */
function reads() {
    const answers: Array<(session: SessionResponse | Error) => void> = []
    return {
        count: () => answers.length,
        read: () =>
            new Promise<SessionResponse>((resolve, reject) => {
                answers.push((answer) =>
                    answer instanceof Error ? reject(answer) : resolve(answer)
                )
            }),
        answer: (n: number, session: SessionResponse | Error) =>
            answers[n]?.(session),
    }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

describe('One session read per connection (NEM-430)', () => {
    it('reads once for every caller, and tells each of them', async () => {
        const session = reads()
        const shared = new SharedSession(session.read)
        let told = 0
        const stops = [1, 2, 3].map(() => shared.subscribe(() => told++))

        shared.connect('lan')
        shared.subscribe(() => told++)
        assert.equal(session.count(), 1)
        assert.equal(shared.current(), null)

        session.answer(0, OWNER)
        await settle()
        assert.deepEqual(shared.current(), OWNER)
        assert.equal(told, 4)

        // A caller that arrives later is served the same read.
        shared.subscribe(() => {})
        assert.equal(session.count(), 1)
        for (const stop of stops) stop()
    })

    it('reads again when the transport changes, and drops a stale answer', async () => {
        const session = reads()
        const shared = new SharedSession(session.read)
        shared.subscribe(() => {})
        shared.connect('lan')

        shared.connect('relay')
        assert.equal(session.count(), 2)
        session.answer(0, { role: 'member', features: [] })
        await settle()
        assert.equal(shared.current(), null)

        session.answer(1, OWNER)
        await settle()
        assert.deepEqual(shared.current(), OWNER)

        // The same transport again is the same connection.
        shared.connect('relay')
        assert.equal(session.count(), 2)
    })

    it('reads nothing offline, or while no caller wants it', async () => {
        const session = reads()
        const shared = new SharedSession(session.read)
        shared.connect('lan')
        assert.equal(session.count(), 0)

        const stop = shared.subscribe(() => {})
        assert.equal(session.count(), 1)
        session.answer(0, OWNER)
        await settle()
        stop()

        shared.connect('offline')
        assert.equal(shared.current(), null)
        shared.subscribe(() => {})
        assert.equal(session.count(), 1)
    })

    it('stays unknown after a refused read until the next connection', async () => {
        const session = reads()
        const shared = new SharedSession(session.read)
        shared.subscribe(() => {})
        shared.connect('lan')
        session.answer(0, new Error('inactive_membership'))
        await settle()

        assert.equal(shared.current(), null)
        shared.subscribe(() => {})
        assert.equal(session.count(), 1)
    })
})
