import { browseMdns, serviceUrls } from '~/lib/mdns-browser'

describe('serviceUrls', () => {
    it('reaches a service at each IPv4 address, then its host name', () => {
        expect(
            serviceUrls({
                name: 'Lake House',
                hostName: 'nemu-lake.local.',
                addresses: ['192.168.1.20', 'fe80::1'],
                port: 6368,
                txt: {},
            })
        ).toEqual(['http://192.168.1.20:6368', 'http://nemu-lake.local:6368'])
    })

    it('skips a service with no usable port', () => {
        expect(
            serviceUrls({
                name: 'x',
                hostName: 'x.local.',
                addresses: ['192.168.1.20'],
                port: 0,
                txt: {},
            })
        ).toEqual([])
    })
})

describe('browseMdns', () => {
    it('finds nothing where the native module is not linked', async () => {
        await expect(browseMdns()).resolves.toEqual([])
    })
})
