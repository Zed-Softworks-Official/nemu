import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import type { LinkPipeEvents } from './local-link.ts'
import { LocalLink } from './local-link.ts'

/** A Local link over a pipe the test speaks for Core on. */
function linkToCore(
    options: { handshakeTimeoutMs?: number; holdMs?: number } = {}
) {
    const core = {
        events: null as LinkPipeEvents | null,
        sent: [] as string[],
        closed: false,
        reply(message: unknown) {
            core.events?.message(JSON.stringify(message))
        },
    }
    const link = new LocalLink((events) => {
        core.events = events
        return {
            send: (text) => {
                core.sent.push(text)
            },
            close: () => {
                core.closed = true
            },
        }
    }, options)
    links.push(link)
    return { link, core }
}

const links: LocalLink[] = []
afterEach(() => {
    for (const link of links.splice(0)) link.close()
})

const refusal = (code: string) => ({
    type: 'commandResult',
    ok: false,
    error: { code, message: code },
})

const response = (requestId: string) => ({
    type: 'response',
    sealed: {
        header: {
            controllerId: 'nemu_home',
            identityEpoch: 1,
            accessClientId: 'client',
            requestId,
        },
        ciphertext: 'AA',
        signature: 'AA',
    },
})

describe('LocalLink', () => {
    it('closes the link when a handshake times out, so a late reply settles nothing', async () => {
        const { link, core } = linkToCore({ handshakeTimeoutMs: 10 })

        await assert.rejects(link.handshake({ type: 'startPairing' }), {
            code: 'timeout',
        })

        assert.equal(link.isOpen(), false)
        assert.equal(core.closed, true)
        await assert.rejects(link.handshake({ type: 'startPairing' }))
        core.reply(refusal('late'))
    })

    it('closes the link rather than drop a held reply it has no room for', () => {
        const { link, core } = linkToCore()
        for (let i = 0; i <= 512; i++) core.reply(response(`request-${i}`))

        assert.equal(link.isOpen(), false)
    })

    it('drops replies nobody read in time, so late ones do not close the link', async () => {
        const { link, core } = linkToCore({ holdMs: 50 })
        for (let i = 0; i < 400; i++) core.reply(response(`late-${i}`))
        await new Promise((resolve) => setTimeout(resolve, 100))
        for (let i = 0; i < 400; i++) core.reply(response(`later-${i}`))

        assert.equal(link.isOpen(), true)
        assert.equal(link.read('client', ['late-0']).length, 0)
        assert.equal(link.read('client', ['later-0']).length, 1)
    })
})
