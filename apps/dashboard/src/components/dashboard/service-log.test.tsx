import { FakeController } from '@nemu/controller/testing'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
        it(`shows the last day of the service's redacted lines over ${lanReachable ? 'LAN' : 'Relay'}`, async () => {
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
            expect(controller.serviceLogRequests).toEqual([
                {
                    via: lanReachable ? 'lan' : 'relay',
                    service: 'zigbee',
                    since: '2026-11-29T14:05:00.000Z',
                },
            ])
        })
    }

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
            controller.serviceLogRequests.map((request) => request.since)
        ).toEqual(['2026-11-29T14:05:00.000Z', '2026-11-30T13:50:00.000Z'])

        for (const [label, since] of [
            ['1 h', '2026-11-30T13:05:00.000Z'],
            ['6 h', '2026-11-30T08:05:00.000Z'],
        ] as const) {
            fireEvent.click(within(range).getByRole('button', { name: label }))
            await waitFor(() =>
                expect(controller.serviceLogRequests.at(-1)?.since).toBe(since)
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
        expect(controller.serviceLogRequests).toHaveLength(1)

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
            within(alert).getByText("The Log reader can't be reached")
        ).toBeInTheDocument()
        expect(
            within(alert).getByText(
                'Nemu reads every Service log through the Log reader, so this says nothing about Zigbee itself. Zigbee’s own status is on the System page.'
            )
        ).toBeInTheDocument()
        expect(
            screen.queryByRole('list', { name: 'Log lines' })
        ).not.toBeInTheDocument()

        controller.logReaderAvailable = true
        controller.serviceLog = { lines: ['back again'], truncated: false }
        fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))

        expect(await shownLines()).toEqual(['back again'])
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('tells a Member that only Owners read Service logs', async () => {
        const controller = home()
        controller.role = 'member'
        renderWithController(<ServiceLog service="core" />, controller)

        const alert = await screen.findByRole('alert')
        expect(
            within(alert).getByText('Only Owners can read Service logs')
        ).toBeInTheDocument()
        expect(
            within(alert).queryByRole('button', { name: 'Retry' })
        ).not.toBeInTheDocument()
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
