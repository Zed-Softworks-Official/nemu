// The signed Local link answer against the shared vectors. Core's
// `relay_crypto::local_link_answer` signs the same inputs. To regenerate the
// fixture after a deliberate format change, run `NEMU_WRITE_VECTORS=1 pnpm
// test`, then `pnpm exec biome format --write testdata`, then Core's
// `cargo test local_link_answer`.

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { buildLocalLinkAnswerVectors } from './build-local-link-answer-vectors.ts'
import {
    LocalLinkAnswerError,
    verifyLocalLinkAnswer,
} from './local-link-answer.ts'

const FIXTURE_URL = new URL(
    '../../../testdata/relay-crypto/local-link-answers.json',
    import.meta.url
)

type Vectors = Awaited<ReturnType<typeof buildLocalLinkAnswerVectors>>

const built = await buildLocalLinkAnswerVectors()
if (process.env.NEMU_WRITE_VECTORS === '1') {
    writeFileSync(FIXTURE_URL, `${JSON.stringify(built, null, 4)}\n`)
}
const fixture = JSON.parse(readFileSync(FIXTURE_URL, 'utf8')) as Vectors

describe('signed Local link answers', () => {
    it('build to exactly the checked-in vectors', () => {
        assert.deepEqual(built, fixture)
    })

    it('verify for the Controller ID and offer they answer', () => {
        for (const vector of fixture.answers) {
            assert.deepEqual(
                verifyLocalLinkAnswer(vector.signed, vector.expected),
                {
                    answer: vector.signed.answer,
                    fingerprint: vector.signed.fingerprint,
                },
                vector.name
            )
        }
    })

    it('are refused when tampered with or for the wrong Controller', () => {
        assert.ok(fixture.rejections.length > 0)
        for (const vector of fixture.rejections) {
            assert.throws(
                () => verifyLocalLinkAnswer(vector.signed, vector.expected),
                (error: unknown) =>
                    error instanceof LocalLinkAnswerError &&
                    error.code === vector.code,
                vector.name
            )
        }
    })

    it('are refused when they are not a signed answer at all', () => {
        const expected = fixture.answers[0]?.expected
        assert.ok(expected)
        for (const signed of [null, 'answer', { answer: 'v=0' }]) {
            assert.throws(
                () => verifyLocalLinkAnswer(signed, expected),
                (error: unknown) =>
                    error instanceof LocalLinkAnswerError &&
                    error.code === 'malformed'
            )
        }
    })
})
