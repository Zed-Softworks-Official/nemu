import {
    CONNECTION_LOST_MESSAGE,
    type CommandRequest,
    UNCONFIRMED_MESSAGE,
    useCommandTracker,
} from '@nemu/controller'
import {
    ApiError,
    type CommandResult,
    type Device,
    type DeviceEvent,
    deviceSchema,
} from '@nemu/protocol'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const WINDOW_MS = 1_000

function lamp(state: 'ON' | 'OFF'): Device {
    return deviceSchema.parse({
        id: 'lamp',
        name: 'Lamp',
        type: 'light',
        online: true,
        state: { state },
    })
}

const ON: CommandRequest<boolean> = {
    deviceId: 'lamp',
    control: 'power',
    desired: true,
    payload: { state: 'ON' },
    reportedBy: (device) => device.state?.state === 'ON',
}

const ACCEPTED: CommandResult = {
    requestId: 'request-1',
    ok: true,
}

function track(sendCommand: () => Promise<CommandResult>, live = true) {
    const listeners = new Set<(event: DeviceEvent) => void>()
    const subscribeEvents = (cb: (event: DeviceEvent) => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
    }
    const sent = vi.fn(sendCommand)
    const { result, rerender } = renderHook(
        ({ devices }) =>
            useCommandTracker<boolean>({
                devices,
                live,
                accessClient: 'browser',
                sendCommand: sent,
                subscribeEvents,
                confirmationWindowMs: WINDOW_MS,
            }),
        { initialProps: { devices: [lamp('OFF')] } }
    )
    return {
        sent,
        command: () => result.current.commandFor('lamp', 'power'),
        send: () => act(() => result.current.send(ON)),
        start: () =>
            act(() => {
                void result.current.send(ON)
            }),
        dismiss: () => act(() => result.current.dismiss('lamp', 'power')),
        report: (state: 'ON' | 'OFF') => rerender({ devices: [lamp(state)] }),
        push: (event: DeviceEvent) =>
            act(() => {
                for (const listener of listeners) listener(event)
            }),
        wait: (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms)),
    }
}

describe('A tracked Command', () => {
    beforeEach(() => {
        vi.useFakeTimers()
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it('goes from accepted to confirmed when the Device reports it', async () => {
        const tracker = track(async () => ACCEPTED)
        await tracker.send()
        expect(tracker.command()).toEqual({ phase: 'pending', desired: true })

        tracker.report('ON')
        expect(tracker.command()).toEqual({ phase: 'confirmed', desired: true })

        await tracker.wait(3_000)
        expect(tracker.command()).toBeUndefined()
    })

    it('is unconfirmed when the Device stays silent, and confirmed if it reports late', async () => {
        const tracker = track(async () => ACCEPTED)
        await tracker.send()
        await tracker.wait(WINDOW_MS)
        expect(tracker.command()).toEqual({
            phase: 'unconfirmed',
            message: UNCONFIRMED_MESSAGE,
            desired: true,
        })

        tracker.report('ON')
        expect(tracker.command()?.phase).toBe('confirmed')
    })

    it('is unconfirmed, not failed, when the connection drops before an answer', async () => {
        const tracker = track(() =>
            Promise.reject(new ApiError('network_error', 'closed'))
        )
        await tracker.send()
        expect(tracker.command()).toEqual({
            phase: 'unconfirmed',
            message: CONNECTION_LOST_MESSAGE,
            desired: true,
        })
    })

    it('is confirmed when the Device reported it before the connection dropped', async () => {
        let drop = (_error: Error) => {}
        const tracker = track(
            () =>
                new Promise((_resolve, reject) => {
                    drop = reject
                })
        )
        tracker.start()
        tracker.report('ON')
        drop(new ApiError('network_error', 'closed'))
        await tracker.wait(0)
        expect(tracker.command()?.phase).toBe('confirmed')
    })

    it('stays dismissed when the answer comes later', async () => {
        let answer = (_result: CommandResult) => {}
        const tracker = track(
            () =>
                new Promise((resolve) => {
                    answer = resolve
                })
        )
        tracker.start()
        expect(tracker.command()?.phase).toBe('sending')
        tracker.dismiss()
        answer(ACCEPTED)
        await tracker.wait(WINDOW_MS)
        expect(tracker.command()).toBeUndefined()
    })

    it('takes a failure the Controller pushes later', async () => {
        const tracker = track(async () => ACCEPTED)
        await tracker.send()
        tracker.push({
            type: 'commandResult',
            requestId: 'request-1',
            ok: false,
            error: { code: 'mqtt_error', message: 'raw' },
        })
        expect(tracker.command()?.phase).toBe('failed')

        tracker.dismiss()
        expect(tracker.command()).toBeUndefined()
    })

    it('sends one Command per control at a time', async () => {
        const tracker = track(async () => ACCEPTED)
        await tracker.send()
        await tracker.send()
        expect(tracker.sent).toHaveBeenCalledTimes(1)
    })

    it('sends nothing while the Controller is out of reach', async () => {
        const tracker = track(async () => ACCEPTED, false)
        await tracker.send()
        expect(tracker.sent).not.toHaveBeenCalled()
        expect(tracker.command()).toBeUndefined()
    })
})
