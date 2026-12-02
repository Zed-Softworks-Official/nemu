import { browseMdns, serviceAddresses } from '~/lib/mdns-browser'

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
    it('finds nothing where the native module is not linked', async () => {
        await expect(browseMdns()).resolves.toEqual([])
    })
})
