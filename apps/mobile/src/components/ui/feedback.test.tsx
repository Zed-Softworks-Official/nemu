import { act, render, screen } from '@testing-library/react-native'
import { Lamp } from 'lucide-react-native'
import { AccessibilityInfo } from 'react-native'

import { NativePicker } from '../native-picker'
import { NativeTimeField } from '../native-time-field'
import { Empty } from './empty'
import { Notice } from './notice'

const alerts = () =>
    screen.container.queryAll(
        ({ props }) => props.accessibilityRole === 'alert'
    )
const spinners = () =>
    screen.container.queryAll(({ type }) => type === 'ActivityIndicator')

afterEach(() => jest.restoreAllMocks())

it('announces a failed load, and leaves an empty list alone', async () => {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility')
    const { rerender } = await render(
        <Empty description="Nothing arrived." failed title="Couldn’t load" />
    )
    expect(alerts()).toHaveLength(1)
    expect(announce).toHaveBeenCalledWith('Couldn’t load. Nothing arrived.')

    announce.mockClear()
    await rerender(<Empty icon={Lamp} title="No Devices yet" />)
    expect(alerts()).toHaveLength(0)
    expect(announce).not.toHaveBeenCalled()
})

it('announces a warning that stays, once, however many screens show it', async () => {
    jest.useFakeTimers()
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility')
    const { unmount } = await render(
        <Notice title="Gone at once" tone="warning" />
    )
    await unmount()
    await render(
        <>
            <Notice title="Can’t reach the Controller" tone="warning" />
            <Notice title="Can’t reach the Controller" tone="warning" />
            <Notice title="Home network" />
        </>
    )
    await act(() => jest.advanceTimersByTimeAsync(1_000))
    expect(announce.mock.calls).toEqual([['Can’t reach the Controller']])
    jest.useRealTimers()
})

it('shows a spinner in a busy Notice', async () => {
    const { rerender } = await render(<Notice busy title="Connecting…" />)
    expect(spinners()).toHaveLength(1)
    await rerender(<Notice title="Connected" />)
    expect(spinners()).toHaveLength(0)
})

it('keeps native picker and time fields as tall as an Input', async () => {
    await render(
        <>
            <NativePicker
                disabled={false}
                label="Type"
                onChange={() => {}}
                options={[{ value: 'once', label: 'Once' }]}
                selected="once"
            />
            <NativeTimeField
                disabled={false}
                label="Time"
                mode="time"
                onChange={() => {}}
                value="07:00"
            />
        </>
    )
    expect(
        screen.getByRole('button', { name: 'Once' }).props.className
    ).toContain('h-12')
    expect(screen.getByLabelText('Time').props.className).toContain('h-12')
})
