// The browser's Updater link (ADR-0044) reads the Updater's status body;
// each read is numbered, and the Updater's reply names the read it answers.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FakeDataChannel, FakeUpdater } from './fake-local-link.ts'
import { MAX_FRAME_BYTES } from './link-frames.ts'
import { dataChannelPipe } from './link-pipes.ts'
import { UpdaterLink } from './updater-link.ts'

function linkTo(updater: FakeUpdater, readTimeoutMs: number) {
    const client = new FakeDataChannel(MAX_FRAME_BYTES)
    updater.attach(client)
    return new UpdaterLink(dataChannelPipe(client), { readTimeoutMs })
}

describe('Reading the Updater over its link', () => {
    it("never takes a timed-out read's late reply as the next read's", async () => {
        const updater = new FakeUpdater()
        const link = linkTo(updater, 50)
        try {
            // The first reply comes after its read gave up, and while the
            // second read still waits for its own.
            updater.replyDelaysMs.push(60, 30)
            await assert.rejects(link.readStatus())
            updater.status = {
                updating: true,
                kind: 'install',
                step: 'installing',
                stepProgress: { done: 1, total: 3 },
            }

            assert.equal((await link.readStatus()).step, 'installing')
        } finally {
            link.close()
        }
    })
})
