import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    ApiError,
    type CommandResult,
    NOT_CONNECTED_ERROR_CODE,
    RELAY_DISCONNECTED_ERROR_CODE,
} from '@nemu/protocol'
import {
    answerFromError,
    answerFromResult,
    CONNECTION_LOST_MESSAGE,
    commandStatus,
    UNCONFIRMED_MESSAGE,
} from './command-outcome.ts'

function result(over: Partial<CommandResult>): CommandResult {
    return { requestId: 'request-1', ok: true, ...over }
}

describe('What became of a Command', () => {
    it('follows the outcome the Controller reports', () => {
        assert.deepEqual(answerFromResult(result({}), 'phone'), {
            phase: 'pending',
        })
        assert.deepEqual(
            answerFromResult(result({ outcome: 'confirmed' }), 'phone'),
            { phase: 'confirmed' }
        )
        assert.deepEqual(
            answerFromResult(
                result({ ok: false, outcome: 'unconfirmed' }),
                'phone'
            ),
            { phase: 'unconfirmed', message: UNCONFIRMED_MESSAGE }
        )
        assert.deepEqual(
            answerFromResult(
                result({
                    ok: false,
                    outcome: 'rejected',
                    error: { code: 'unavailable', message: 'raw' },
                }),
                'phone'
            ),
            {
                phase: 'rejected',
                message:
                    'The Device is unavailable, so the Controller did not send this.',
            }
        )
    })

    it('reads the code when a result has no outcome', () => {
        const answer = (code: string) =>
            answerFromResult(
                result({ ok: false, error: { code, message: 'raw' } }),
                'browser'
            ).phase
        assert.equal(answer('device_not_found'), 'rejected')
        assert.equal(answer('mqtt_error'), 'failed')
        assert.equal(answer('unconfirmed'), 'unconfirmed')
    })

    it('calls a Command unconfirmed when the connection dropped before an answer', () => {
        for (const error of [
            new ApiError('network_error', 'closed'),
            new ApiError('timeout', 'late'),
            new Error('Relay command timed out'),
            null,
        ]) {
            assert.deepEqual(answerFromError(error, 'browser'), {
                phase: 'unconfirmed',
                message: CONNECTION_LOST_MESSAGE,
            })
        }
    })

    it('names the phone or the browser that never sent it', () => {
        assert.deepEqual(
            answerFromError(
                new ApiError(NOT_CONNECTED_ERROR_CODE, 'raw'),
                'browser'
            ),
            {
                phase: 'failed',
                message:
                    'This browser is not connected to the Home, so this was not sent.',
            }
        )
        assert.deepEqual(
            answerFromError(
                new ApiError(RELAY_DISCONNECTED_ERROR_CODE, 'raw'),
                'phone'
            ),
            {
                phase: 'failed',
                message: 'This phone lost the Relay, so this was not sent.',
            }
        )
    })

    it('puts each step in the same words', () => {
        assert.deepEqual(commandStatus({ phase: 'sending' }, 'on'), {
            kind: 'line',
            text: 'Sending on…',
        })
        assert.deepEqual(commandStatus({ phase: 'pending' }, 'on'), {
            kind: 'line',
            text: 'Accepted. Waiting for the Device to report on…',
        })
        assert.deepEqual(commandStatus({ phase: 'confirmed' }, '40%'), {
            kind: 'line',
            text: 'Confirmed: 40%',
        })
        assert.deepEqual(
            commandStatus({ phase: 'failed', message: 'Why.' }, 'off'),
            {
                kind: 'notice',
                title: 'Failed: off',
                description: 'Why.',
                tone: 'destructive',
            }
        )
        assert.deepEqual(
            commandStatus({ phase: 'unconfirmed', message: 'Why.' }, 'off'),
            {
                kind: 'notice',
                title: 'Not confirmed: off',
                description: 'Why.',
                tone: 'warning',
            }
        )
    })
})
