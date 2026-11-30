import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
    claimLinkController,
    isLocalDevDashboard,
    lanDiscoveryCandidates,
} from './discovery.ts'

const globals = globalThis as { window?: unknown }

describe('discovery on React Native', () => {
    afterEach(() => {
        delete globals.window
    })

    it('treats a window without location as not the local dashboard', () => {
        // React Native defines `window` but not `window.location`.
        globals.window = {}
        assert.equal(isLocalDevDashboard(), false)
        assert.doesNotThrow(() =>
            lanDiscoveryCandidates(['https://home.lan.nemu.sh:6368'])
        )
    })
})

describe('claimLinkController', () => {
    it('keeps the origin of an issued, nemu.local or private LAN Controller over https', () => {
        assert.equal(
            claimLinkController('https://abc123.lan.nemu.sh:6368'),
            'https://abc123.lan.nemu.sh:6368'
        )
        assert.equal(
            claimLinkController('https://nemu.local:6368/'),
            'https://nemu.local:6368'
        )
        for (const ip of [
            '10.0.0.7',
            '172.16.4.2',
            '172.31.255.1',
            '192.168.1.50',
        ]) {
            assert.equal(
                claimLinkController(`https://${ip}:6368`),
                `https://${ip}:6368`
            )
        }
        assert.equal(
            claimLinkController(' https://192.168.1.50:6368/setup?x=1#y '),
            'https://192.168.1.50:6368'
        )
    })

    it('refuses anything that is not a Controller on this network', () => {
        for (const link of [
            null,
            '',
            'not a url',
            'http://192.168.1.50:6368',
            'http://abc.lan.nemu.sh:6368',
            'javascript:alert(1)',
            'https://evil.example',
            'https://lan.nemu.sh',
            'https://abc.lan.nemu.sh.evil.example',
            'https://evillan.nemu.sh',
            'https://nemu.local.evil.example',
            'https://8.8.8.8:6368',
            'https://172.32.0.1',
            'https://127.0.0.1:6368',
            'https://169.254.1.1',
            'https://user:pw@192.168.1.50:6368',
            'https://192.168.1.50@evil.example',
        ]) {
            assert.equal(claimLinkController(link), null, String(link))
        }
    })
})
