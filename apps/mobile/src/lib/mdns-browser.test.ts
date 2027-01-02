import {
    browseMdns,
    type LanBrowserOptions,
    type MdnsService,
    serviceAddresses,
} from '~/lib/mdns-browser'

describe('serviceAddresses', () => {
    it('reaches a service at each IPv4 address, then its host name, with its Controller ID', () => {
        expect(
            serviceAddresses({
                name: 'Lake House',
                hostName: 'nemu-lake.local.',
                addresses: ['192.168.1.20', 'fe80::1'],
                port: 6368,
                txt: { controllerId: 'nemu_lake' },
            })
        ).toEqual([
            { host: '192.168.1.20', controllerId: 'nemu_lake' },
            { host: 'nemu-lake.local', controllerId: 'nemu_lake' },
        ])
    })

    it('leaves the Controller ID out when the TXT record has none', () => {
        expect(
            serviceAddresses({
                name: 'x',
                hostName: 'x.local.',
                addresses: ['192.168.1.20'],
                port: 6368,
                txt: {},
            })
        ).toEqual([{ host: '192.168.1.20' }, { host: 'x.local' }])
    })
})

describe('browseMdns', () => {
    const LAKE: MdnsService = {
        name: 'Lake House',
        hostName: 'nemu-lake.local.',
        addresses: ['192.168.1.20'],
        port: 6368,
        txt: { controllerId: 'nemu_lake' },
    }
    const STUDIO: MdnsService = {
        name: 'Studio',
        hostName: 'nemu-studio.local.',
        addresses: ['192.168.1.21'],
        port: 6368,
        txt: { controllerId: 'nemu_studio' },
    }

    afterEach(() => {
        jest.useRealTimers()
        jest.dontMock('@inthepocket/react-native-service-discovery')
        jest.resetModules()
    })

    async function browsing(options?: LanBrowserOptions) {
        jest.useFakeTimers()
        const listeners = new Set<(service: MdnsService) => void>()
        const startSearch = jest.fn(async () => {})
        const stopSearch = jest.fn(async () => {})
        jest.doMock(
            '@inthepocket/react-native-service-discovery',
            () => ({
                addEventListener: (
                    _event: string,
                    listener: (service: MdnsService) => void
                ) => {
                    listeners.add(listener)
                    return { remove: () => listeners.delete(listener) }
                },
                startSearch,
                stopSearch,
            }),
            { virtual: true }
        )
        let hosts: string[] | null = null
        void browseMdns(options).then((addresses) => {
            hosts = addresses.map((address) => address.host)
        })
        await jest.advanceTimersByTimeAsync(0)
        return {
            startSearch,
            stopSearch,
            hosts: () => hosts,
            find: async (service: MdnsService) => {
                for (const listener of listeners) listener(service)
                await jest.advanceTimersByTimeAsync(0)
            },
        }
    }

    it('finds nothing where the native module is not linked', async () => {
        await expect(browseMdns()).resolves.toEqual([])
    })

    it('stops as soon as the wanted Controller is found', async () => {
        const browse = await browsing({ controllerId: 'nemu_lake' })
        expect(browse.startSearch).toHaveBeenCalledWith('nemu')
        expect(browse.hosts()).toBeNull()

        await browse.find(LAKE)

        expect(browse.hosts()).toEqual(['192.168.1.20', 'nemu-lake.local'])
        expect(browse.stopSearch).toHaveBeenCalledWith('nemu')
        expect(jest.getTimerCount()).toBe(0)
    })

    it.each([
        ['only another Controller is found', { controllerId: 'nemu_lake' }],
        ['no Controller is wanted', undefined],
    ])('keeps the full window when %s', async (_case, options) => {
        const browse = await browsing(options)
        await browse.find(STUDIO)

        await jest.advanceTimersByTimeAsync(1_999)
        expect(browse.hosts()).toBeNull()
        expect(browse.stopSearch).not.toHaveBeenCalled()

        await jest.advanceTimersByTimeAsync(1)
        expect(browse.hosts()).toEqual(['192.168.1.21', 'nemu-studio.local'])
        expect(browse.stopSearch).toHaveBeenCalledWith('nemu')
    })

    it('stops when its search is called off', async () => {
        const abort = new AbortController()
        const browse = await browsing({ signal: abort.signal })

        abort.abort()
        await jest.advanceTimersByTimeAsync(0)

        expect(browse.hosts()).toEqual([])
        expect(browse.stopSearch).toHaveBeenCalledWith('nemu')
    })
})
