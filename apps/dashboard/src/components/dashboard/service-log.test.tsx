import { ControllerProvider } from '@nemu/controller'
import {
    FakeController,
    fakeAccessClientKeyStore,
    fakeControllerConnectors,
} from '@nemu/controller/testing'
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from '@testing-library/react'
import { type ReactNode, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Reconnect } from '~/test/reconnect'
import {
    DASHBOARD_ACCESS_CLIENT_ID,
    renderWithController,
} from '~/test/render-with-controller'
import { ServiceLog } from './service-log'

function home(options?: { lanReachable?: boolean }) {
    return new FakeController({
        controllerId: 'lake',
        name: 'Lake House',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        lanReachable: options?.lanReachable ?? true,
        role: 'owner',
    })
}

async function shownLines(): Promise<string[]> {
    const list = await screen.findByRole('list', { name: 'Log lines' })
    return within(list)
        .getAllByRole('listitem')
        .map((line) => line.textContent ?? '')
}

function Closable({ children }: { children: ReactNode }) {
    const [open, setOpen] = useState(true)
    return (
        <>
            {open ? children : null}
            <button onClick={() => setOpen(false)} type="button">
                Close page
            </button>
        </>
    )
}

function textOf(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error)
        reader.readAsText(blob)
    })
}

describe('Service log page', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(new Date('2026-11-30T14:05:00Z'))
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    for (const lanReachable of [true, false]) {
        it(`shows the last day of the service's redacted lines over ${lanReachable ? 'a Local link' : 'Relay'}`, async () => {
            const controller = home({ lanReachable })
            controller.serviceLog = {
                lines: ['zigbee started', 'coordinator [redacted]'],
                truncated: false,
            }
            renderWithController(<ServiceLog service="zigbee" />, controller)

            expect(
                screen.getByRole('heading', { name: 'Zigbee' })
            ).toBeInTheDocument()
            expect(await shownLines()).toEqual([
                'zigbee started',
                'coordinator [redacted]',
            ])
            expect(
                lanReachable
                    ? controller.serviceLogTailRequests
                    : controller.serviceLogRequests
            ).toEqual([
                {
                    via: lanReachable ? 'lan' : 'relay',
                    service: 'zigbee',
                    since: '2026-11-29T14:05:00.000Z',
                },
            ])
        })
    }

    describe('live tail on the Home network', () => {
        it('starts from the snapshot, then appends each new line', async () => {
            const controller = home()
            controller.serviceLog = {
                lines: ['core started'],
                truncated: false,
            }
            renderWithController(<ServiceLog service="core" />, controller)
            expect(await shownLines()).toEqual(['core started'])
            expect(screen.getByText('Live')).toBeInTheDocument()

            act(() => {
                controller.appendServiceLog('device [redacted] joined')
                controller.appendServiceLog('device [redacted] left')
            })

            expect(await shownLines()).toEqual([
                'core started',
                'device [redacted] joined',
                'device [redacted] left',
            ])
            expect(controller.serviceLogTailRequests).toEqual([
                {
                    via: 'lan',
                    service: 'core',
                    since: '2026-11-29T14:05:00.000Z',
                },
            ])
            expect(controller.serviceLogRequests).toEqual([])
        })

        it('holds new lines while paused and shows them on resume', async () => {
            const controller = home()
            controller.serviceLog = {
                lines: ['core started'],
                truncated: false,
            }
            renderWithController(<ServiceLog service="core" />, controller)
            await shownLines()

            fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
            act(() => {
                controller.appendServiceLog('while paused 1')
                controller.appendServiceLog('while paused 2')
            })

            expect(await shownLines()).toEqual(['core started'])
            expect(screen.getByText('Paused · 2 new lines')).toBeInTheDocument()

            fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
            act(() => controller.appendServiceLog('after resume'))

            expect(await shownLines()).toEqual([
                'core started',
                'while paused 1',
                'while paused 2',
                'after resume',
            ])
            expect(screen.getByText('Live')).toBeInTheDocument()
            expect(controller.serviceLogTailRequests).toHaveLength(1)
        })

        it('counts every line held while paused past 2,000, and says on resume that the oldest were dropped', async () => {
            const controller = home()
            controller.serviceLog = { lines: [], truncated: false }
            renderWithController(<ServiceLog service="core" />, controller)
            await screen.findByText('Live')

            fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
            act(() => {
                for (let n = 1; n <= 2_500; n++) {
                    controller.appendServiceLog(`held ${n}`)
                }
            })

            expect(
                screen.getByText('Paused · 2,500 new lines')
            ).toBeInTheDocument()

            fireEvent.click(screen.getByRole('button', { name: 'Resume' }))

            const lines = await shownLines()
            expect(lines).toHaveLength(2_000)
            expect(lines[0]).toBe('held 501')
            expect(lines.at(-1)).toBe('held 2500')
            expect(
                screen.getByText(
                    '2,000 lines · older lines dropped to keep the latest 2,000'
                )
            ).toBeInTheDocument()
        })

        it('keeps the latest 2,000 lines and drops the oldest', async () => {
            const controller = home()
            controller.serviceLog = {
                lines: Array.from({ length: 1_999 }, (_, n) => `line ${n + 1}`),
                truncated: false,
            }
            renderWithController(<ServiceLog service="core" />, controller)
            expect(await shownLines()).toHaveLength(1_999)
            expect(screen.getByText('1,999 lines')).toBeInTheDocument()

            act(() => {
                for (const line of ['new 1', 'new 2', 'new 3']) {
                    controller.appendServiceLog(line)
                }
            })

            const lines = await shownLines()
            expect(lines).toHaveLength(2_000)
            expect(lines.slice(0, 2)).toEqual(['line 3', 'line 4'])
            expect(lines.slice(-3)).toEqual(['new 1', 'new 2', 'new 3'])
            expect(
                screen.getByText(
                    '2,000 lines · older lines dropped to keep the latest 2,000'
                )
            ).toBeInTheDocument()
        })

        it('freezes when the Home network is lost, and does not move to Relay on its own', async () => {
            const controller = home()
            controller.serviceLog = {
                lines: ['core started'],
                truncated: false,
            }
            renderWithController(<ServiceLog service="core" />, controller)
            await shownLines()

            act(() => {
                controller.appendServiceLog('before the drop')
                controller.loseLan()
                controller.appendServiceLog('after the drop')
            })

            const frozen = await screen.findByRole('status')
            expect(
                within(frozen).getByText('Live tail needs the Home network')
            ).toBeInTheDocument()
            expect(await shownLines()).toEqual([
                'core started',
                'before the drop',
            ])
            expect(screen.queryByText('Live')).not.toBeInTheDocument()
            expect(
                screen.queryByRole('button', { name: 'Pause' })
            ).not.toBeInTheDocument()
            expect(controller.serviceLogRequests).toEqual([])

            controller.serviceLog = {
                lines: ['read over Relay'],
                truncated: false,
            }
            fireEvent.click(
                within(frozen).getByRole('button', { name: 'Try again' })
            )

            await waitFor(async () =>
                expect(await shownLines()).toEqual(['read over Relay'])
            )
            expect(controller.serviceLogRequests).toEqual([
                {
                    via: 'relay',
                    service: 'core',
                    since: '2026-11-29T14:05:00.000Z',
                },
            ])
            expect(
                screen.getByText('This is a snapshot of the most recent lines.')
            ).toBeInTheDocument()
        })

        it('freezes after 30 minutes without activity, and resumes with a new tail', async () => {
            const controller = home()
            controller.serviceLog = {
                lines: ['core started'],
                truncated: false,
            }
            renderWithController(<ServiceLog service="core" />, controller)
            await shownLines()

            fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
            act(() => {
                controller.appendServiceLog('held while paused')
                controller.endServiceLogTailsFromCore('idle')
            })

            const frozen = await screen.findByRole('status')
            expect(
                within(frozen).getByText(
                    'Live tail stopped after 30 minutes without activity'
                )
            ).toBeInTheDocument()
            expect(await shownLines()).toEqual([
                'core started',
                'held while paused',
            ])
            expect(
                screen.queryByRole('button', { name: 'Resume' })
            ).not.toBeInTheDocument()

            controller.serviceLog = {
                lines: ['tailing again'],
                truncated: false,
            }
            fireEvent.click(
                within(frozen).getByRole('button', { name: 'Resume live tail' })
            )

            await waitFor(async () =>
                expect(await shownLines()).toEqual(['tailing again'])
            )
            expect(screen.getByText('Live')).toBeInTheDocument()
            expect(controller.serviceLogTailRequests).toHaveLength(2)
        })

        it("freezes when the service's log ends", async () => {
            const controller = home()
            controller.serviceLog = { lines: ['matter up'], truncated: false }
            renderWithController(<ServiceLog service="matter" />, controller)
            await shownLines()

            act(() => controller.endServiceLogTailsFromCore('closed'))

            const frozen = await screen.findByRole('status')
            expect(
                within(frozen).getByText('Live tail ended')
            ).toBeInTheDocument()
            expect(
                within(frozen).getByRole('button', { name: 'Resume live tail' })
            ).toBeInTheDocument()
        })

        it('ends its tail when the page closes, and says when the Controller already runs four', async () => {
            const controller = home()
            controller.serviceLog = { lines: ['core up'], truncated: false }
            renderWithController(
                <Closable>
                    <ServiceLog service="core" />
                </Closable>,
                controller
            )
            await shownLines()
            fireEvent.click(screen.getByRole('button', { name: 'Close page' }))

            renderWithController(
                (
                    [
                        'core',
                        'zigbee',
                        'matter',
                        'updater',
                        'mqttBroker',
                    ] as const
                ).map((service) => (
                    <ServiceLog key={service} service={service} />
                )),
                controller
            )

            const alert = await screen.findByRole('alert')
            expect(
                within(alert).getByText('Four live tails are already open')
            ).toBeInTheDocument()
            expect(screen.getAllByRole('alert')).toHaveLength(1)
            expect(controller.serviceLogTailRequests).toHaveLength(5)
        })
    })

    it('waits for a new Controller connection to connect before reading from it', async () => {
        const controller = home()
        controller.serviceLog = { lines: ['core started'], truncated: false }
        const keys = fakeAccessClientKeyStore({
            [controller.controllerId]: DASHBOARD_ACCESS_CLIENT_ID,
        })
        const connectors = fakeControllerConnectors(controller)
        const page = () => (
            <ControllerProvider
                accessClientKeyStore={keys}
                connectors={{ ...connectors }}
                controllerId={controller.controllerId}
            >
                <ServiceLog service="core" />
            </ControllerProvider>
        )
        const view = render(page())
        expect(await shownLines()).toEqual(['core started'])

        view.rerender(page())

        await waitFor(() =>
            expect(controller.serviceLogTailRequests).toHaveLength(2)
        )
        expect(await shownLines()).toEqual(['core started'])
        expect(screen.getByText('Live')).toBeInTheDocument()
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('reads a new snapshot when the Owner picks another since range', async () => {
        const controller = home()
        controller.serviceLog = { lines: ['a day of lines'], truncated: false }
        renderWithController(<ServiceLog service="core" />, controller)
        expect(await shownLines()).toEqual(['a day of lines'])
        const range = screen.getByRole('group', { name: 'Since' })
        expect(
            within(range).getByRole('button', { name: '24 h' })
        ).toHaveAttribute('aria-pressed', 'true')

        controller.serviceLog = {
            lines: ['the last 15 minutes'],
            truncated: false,
        }
        fireEvent.click(within(range).getByRole('button', { name: '15 min' }))

        await waitFor(async () =>
            expect(await shownLines()).toEqual(['the last 15 minutes'])
        )
        expect(
            within(range).getByRole('button', { name: '15 min' })
        ).toHaveAttribute('aria-pressed', 'true')
        expect(
            controller.serviceLogTailRequests.map((request) => request.since)
        ).toEqual(['2026-11-29T14:05:00.000Z', '2026-11-30T13:50:00.000Z'])

        for (const [label, since] of [
            ['1 h', '2026-11-30T13:05:00.000Z'],
            ['6 h', '2026-11-30T08:05:00.000Z'],
        ] as const) {
            fireEvent.click(within(range).getByRole('button', { name: label }))
            await waitFor(() =>
                expect(controller.serviceLogTailRequests.at(-1)?.since).toBe(
                    since
                )
            )
        }
    })

    it('narrows the loaded lines to those containing the search text, ignoring case', async () => {
        const controller = home()
        controller.serviceLog = {
            lines: [
                'zigbee started',
                'coordinator ERROR: timeout',
                'retrying after error',
            ],
            truncated: false,
        }
        renderWithController(<ServiceLog service="zigbee" />, controller)
        await shownLines()

        fireEvent.change(
            screen.getByRole('searchbox', { name: 'Search lines' }),
            {
                target: { value: 'error' },
            }
        )

        expect(await shownLines()).toEqual([
            'coordinator ERROR: timeout',
            'retrying after error',
        ])
        expect(screen.getByText('2 of 3 lines')).toBeInTheDocument()
        expect(controller.serviceLogTailRequests).toHaveLength(1)

        fireEvent.change(
            screen.getByRole('searchbox', { name: 'Search lines' }),
            {
                target: { value: 'pairing' },
            }
        )
        expect(
            screen.getByText('No loaded line contains “pairing”.')
        ).toBeInTheDocument()
    })

    it('says when the size cap left out older lines', async () => {
        const controller = home({ lanReachable: false })
        controller.serviceLog = { lines: ['the newest line'], truncated: true }
        renderWithController(<ServiceLog service="matter" />, controller)

        expect(await shownLines()).toEqual(['the newest line'])
        expect(
            screen.getByText('Older lines were left out')
        ).toBeInTheDocument()

        controller.serviceLog = { lines: ['all of it'], truncated: false }
        fireEvent.click(screen.getByRole('button', { name: '15 min' }))
        await waitFor(async () =>
            expect(await shownLines()).toEqual(['all of it'])
        )
        expect(
            screen.queryByText('Older lines were left out')
        ).not.toBeInTheDocument()
    })

    it("says the Log reader can't be reached, apart from the service's own status, and retries", async () => {
        const controller = home()
        controller.logReaderAvailable = false
        renderWithController(<ServiceLog service="zigbee" />, controller)

        const alert = await screen.findByRole('alert')
        expect(
            within(alert).getByText('The Log reader can’t be reached')
        ).toBeInTheDocument()
        expect(
            within(alert).getByText(
                'Nemu reads every Service log through the Log reader, so this says nothing about Zigbee itself. Zigbee’s own status is in System.'
            )
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('list', { name: 'Log lines' })
        ).not.toBeInTheDocument()

        controller.logReaderAvailable = true
        controller.serviceLog = { lines: ['back again'], truncated: false }
        fireEvent.click(
            within(alert).getByRole('button', { name: 'Try again' })
        )

        expect(await shownLines()).toEqual(['back again'])
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('tells a Member that only Owners read Service logs', async () => {
        const controller = home()
        controller.role = 'member'
        renderWithController(<ServiceLog service="core" />, controller)

        expect(
            await screen.findByText('Only Owners can read Service logs')
        ).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it('says the Controller can’t be reached instead of waiting forever', async () => {
        const controller = home()
        controller.goOffline()
        controller.serviceLog = { lines: ['back again'], truncated: false }
        renderWithController(<ServiceLog service="core" />, controller)

        expect(
            await screen.findByText('Can’t reach the Controller')
        ).toBeInTheDocument()

        controller.lanReachable = true
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

        expect(await shownLines()).toEqual(['back again'])
    })

    it('reads a new snapshot over the Relay on request', async () => {
        const controller = home({ lanReachable: false })
        controller.serviceLog = { lines: ['first'], truncated: false }
        renderWithController(<ServiceLog service="core" />, controller)
        expect(await shownLines()).toEqual(['first'])

        controller.serviceLog = { lines: ['first', 'second'], truncated: false }
        fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))

        await waitFor(async () =>
            expect(await shownLines()).toEqual(['first', 'second'])
        )
    })

    it('keeps the lines and offers no other read while the Controller can’t be reached', async () => {
        const controller = home({ lanReachable: false })
        controller.serviceLog = { lines: ['first'], truncated: false }
        renderWithController(
            <>
                <Reconnect />
                <ServiceLog service="core" />
            </>,
            controller
        )
        expect(await shownLines()).toEqual(['first'])

        controller.goOffline()
        fireEvent.click(screen.getByRole('button', { name: /^Reconnect/ }))
        await screen.findByRole('button', { name: 'Reconnect via offline' })

        expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled()
        expect(screen.getByRole('button', { name: '1 h' })).toBeDisabled()
        expect(await shownLines()).toEqual(['first'])
    })

    it('says when the service wrote nothing', async () => {
        const controller = home()
        controller.serviceLog = { lines: [], truncated: false }
        renderWithController(<ServiceLog service="core" />, controller)

        expect(await screen.findByText('No lines yet')).toBeInTheDocument()
    })

    describe('download', () => {
        function captureDownloads() {
            const downloads: { name: string; blob: Blob }[] = []
            const blobs = new Map<string, Blob>()
            vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
                const url = `blob:nemu/${blobs.size}`
                if (blob instanceof Blob) blobs.set(url, blob)
                return url
            })
            vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
            vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
                function (this: HTMLAnchorElement) {
                    const blob = blobs.get(this.href)
                    if (blob) downloads.push({ name: this.download, blob })
                }
            )
            return downloads
        }

        afterEach(() => {
            vi.restoreAllMocks()
        })

        it('saves the shown lines as a .txt named after the service and the time', async () => {
            const downloads = captureDownloads()
            const controller = home()
            controller.serviceLog = {
                lines: ['mqtt up', 'client [redacted] refused', 'mqtt idle'],
                truncated: false,
            }
            renderWithController(
                <ServiceLog service="mqttBroker" />,
                controller
            )
            await shownLines()

            fireEvent.click(screen.getByRole('button', { name: 'Download' }))
            fireEvent.change(
                screen.getByRole('searchbox', { name: 'Search lines' }),
                { target: { value: 'mqtt' } }
            )
            fireEvent.click(screen.getByRole('button', { name: 'Download' }))

            expect(downloads.map((download) => download.name)).toEqual([
                'mqttBroker-log-2026-11-30T14-05-00Z.txt',
                'mqttBroker-log-2026-11-30T14-05-00Z.txt',
            ])
            expect(downloads.map((download) => download.blob.type)).toEqual([
                'text/plain;charset=utf-8',
                'text/plain;charset=utf-8',
            ])
            expect(
                await Promise.all(
                    downloads.map((download) => textOf(download.blob))
                )
            ).toEqual([
                'mqtt up\nclient [redacted] refused\nmqtt idle\n',
                'mqtt up\nmqtt idle\n',
            ])
        })
    })
})
