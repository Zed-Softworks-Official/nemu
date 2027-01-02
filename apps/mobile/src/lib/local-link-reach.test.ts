import {
    type LinkAttempt,
    parseTypedAddress,
    reachController,
    readUpdaterStatusNear,
} from '~/lib/local-link-reach'
import { FakeHomeNetwork } from '~/test/fake-home-network'

describe('parseTypedAddress', () => {
    it.each([
        ['192.168.1.20', '192.168.1.20'],
        ['  10.0.0.5 ', '10.0.0.5'],
        ['fe80::1', 'fe80::1'],
        ['[FE80::1]', 'fe80::1'],
    ])('takes %p as %p', (typed, address) => {
        expect(parseTypedAddress(typed)).toBe(address)
    })

    it.each([
        '',
        'nemu.local',
        '192.168.1',
        '192.168.1.256',
        'http://192.168.1.20',
        '192.168.1.20:6368',
    ])('refuses %p', (typed) => {
        expect(parseTypedAddress(typed)).toBeNull()
    })
})

describe('reachController', () => {
    it('opens the WebSocket Local link where this Home answers, saying why each address before it failed', async () => {
        const network = new FakeHomeNetwork()
        const lake = network.controller('Lake House', ['192.168.1.20'])
        const other = network.controller('Studio', ['192.168.1.21'])
        network.unregistered('New box', '192.168.1.22')
        network.refusing('192.168.1.23', {
            registered: true,
            controllerId: lake.controllerId,
            name: 'Lake House',
        })
        const attempts: LinkAttempt[] = []

        const { link, host } = await reachController({
            controllerId: lake.controllerId,
            addresses: [
                { host: '192.168.1.21' },
                { host: '192.168.1.22' },
                { host: '192.168.1.24', controllerId: other.controllerId },
                { host: '192.168.1.99' },
                { host: '192.168.1.20' },
                { host: '192.168.1.23', typed: true },
            ],
            identify: network.identify,
            openLink: network.openLink,
            signal: new AbortController().signal,
            onAttempt: (attempt) => attempts.push(attempt),
        })
        link.close()

        expect(host).toBe('192.168.1.20')
        expect(attempts).toEqual([
            { host: '192.168.1.23', typed: true, outcome: 'refused' },
            { host: '192.168.1.21', typed: false, outcome: 'other_controller' },
            { host: '192.168.1.22', typed: false, outcome: 'not_registered' },
            { host: '192.168.1.24', typed: false, outcome: 'other_controller' },
            { host: '192.168.1.99', typed: false, outcome: 'no_answer' },
            { host: '192.168.1.20', typed: false, outcome: 'connected' },
        ])
        expect(network.linkUrls).toEqual([
            'ws://192.168.1.23:6368/link',
            'ws://192.168.1.20:6368/link',
        ])
    })

    it('lists an address that was still silent when its time ran out', async () => {
        const attempts: LinkAttempt[] = []
        const deadline = new AbortController()
        const asked: string[] = []

        await expect(
            reachController({
                controllerId: 'nemu_lake',
                addresses: [{ host: '192.168.1.20' }, { host: '192.168.1.21' }],
                identify: async (baseUrl) => {
                    asked.push(baseUrl)
                    deadline.abort()
                    throw new Error('timed out')
                },
                openLink: new FakeHomeNetwork().openLink,
                signal: deadline.signal,
                onAttempt: (attempt) => attempts.push(attempt),
            })
        ).rejects.toMatchObject({ code: 'not_on_home_network' })

        expect(asked).toEqual(['http://192.168.1.20:6368'])
        expect(attempts).toEqual([
            { host: '192.168.1.20', typed: false, outcome: 'no_answer' },
        ])
    })

    it('says the Home is not on this network when nothing links', async () => {
        const network = new FakeHomeNetwork()
        await expect(
            reachController({
                controllerId: 'nemu_lake',
                addresses: [],
                openLink: network.openLink,
                signal: new AbortController().signal,
            })
        ).rejects.toMatchObject({ code: 'not_on_home_network' })
    })
})

describe('readUpdaterStatusNear', () => {
    const STATUS = { updating: true, kind: 'install', step: 'restarting' }

    it('reads at the host this Home last linked at before browsing', async () => {
        const read = jest.fn(async (host: string) => {
            if (host !== '192.168.1.20') throw new Error('nothing here')
            return STATUS
        })
        const browseLan = jest.fn(async () => [])

        await expect(
            readUpdaterStatusNear({
                controllerId: 'nemu_lake',
                hosts: ['192.168.1.20', null],
                browseLan,
                read,
            })
        ).resolves.toBe(STATUS)
        expect(read.mock.calls).toEqual([['192.168.1.20']])
        expect(browseLan).not.toHaveBeenCalled()
    })

    it('falls back to the addresses mDNS advertises for this Home, and only those', async () => {
        const read = jest.fn(async (host: string) => {
            if (host !== '192.168.1.30') throw new Error('nothing here')
            return STATUS
        })

        await expect(
            readUpdaterStatusNear({
                controllerId: 'nemu_lake',
                hosts: ['192.168.1.20'],
                browseLan: async () => [
                    { host: '192.168.1.21', controllerId: 'nemu_studio' },
                    { host: '192.168.1.22' },
                    { host: '192.168.1.30', controllerId: 'nemu_lake' },
                ],
                read,
            })
        ).resolves.toBe(STATUS)
        expect(read.mock.calls).toEqual([['192.168.1.20'], ['192.168.1.30']])
    })

    it('fails when no address answers', async () => {
        await expect(
            readUpdaterStatusNear({
                controllerId: 'nemu_lake',
                hosts: [],
                browseLan: async () => [],
                read: async () => STATUS,
            })
        ).rejects.toThrow()
    })
})
