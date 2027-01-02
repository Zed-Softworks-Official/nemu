import appJson from '../app.json'

const cleartext = require('../plugins/with-local-network-cleartext') as {
    NETWORK_SECURITY_CONFIG: string
    setNetworkSecurityConfig: (manifest: {
        manifest: { application?: Array<{ $: Record<string, string> }> }
    }) => { manifest: { application: Array<{ $: Record<string, string> }> } }
}

const { expo } = appJson

describe('The app config for Controller health alerts', () => {
    it('puts Android notifications in the channel Convex sends to', () => {
        expect(expo.plugins).toContainEqual([
            'expo-notifications',
            expect.objectContaining({ defaultChannel: 'controller-health' }),
        ])
    })
})

describe('The app config for Local links', () => {
    it('lets iOS reach local addresses, with one Local Network usage string', () => {
        const plist = expo.ios.infoPlist
        expect(plist.NSAppTransportSecurity).toEqual({
            NSAllowsLocalNetworking: true,
        })
        expect(plist.NSLocalNetworkUsageDescription).toMatch(
            /connects directly to your Home's Controller/
        )
        expect(plist.NSBonjourServices).toEqual(['_nemu._tcp'])
    })

    it('gives Android a network security config that allows cleartext to local addresses', () => {
        expect(expo.plugins).toContain('./plugins/with-local-network-cleartext')
        expect(cleartext.NETWORK_SECURITY_CONFIG).toContain(
            '<base-config cleartextTrafficPermitted="true">'
        )
        const manifest = cleartext.setNetworkSecurityConfig({
            manifest: { application: [{ $: {} }] },
        })
        expect(
            manifest.manifest.application[0]?.$['android:networkSecurityConfig']
        ).toBe('@xml/network_security_config')
    })
})
