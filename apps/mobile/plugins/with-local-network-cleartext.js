// Lets the Android app reach the Controller over plain `ws://` and
// `http://` on the Home network (ADR-0044): the Local link at
// `ws://<address>:6368/link` and `identify` beside it. Everything on the
// Local link is sealed to the Controller's pinned key, so it needs no TLS.
//
// Android can't scope a cleartext rule to private address ranges, only to
// named domains, and the person may type any address, so the base config
// permits cleartext. The app's cloud URLs are all `https://`.

const fs = require('node:fs')
const path = require('node:path')
const { withAndroidManifest, withDangerousMod } = require('expo/config-plugins')

const CONFIG_NAME = 'network_security_config'

const NETWORK_SECURITY_CONFIG = `<?xml version="1.0" encoding="utf-8"?>
<!-- Written by plugins/with-local-network-cleartext.js. -->
<network-security-config>
    <base-config cleartextTrafficPermitted="true">
        <trust-anchors>
            <certificates src="system" />
        </trust-anchors>
    </base-config>
</network-security-config>
`

/** Points the app's `<application>` at the network security config. */
function setNetworkSecurityConfig(manifest) {
    const application = manifest.manifest.application?.[0]
    if (!application)
        throw new Error('AndroidManifest.xml has no <application>')
    application.$['android:networkSecurityConfig'] = `@xml/${CONFIG_NAME}`
    return manifest
}

function withLocalNetworkCleartext(config) {
    config = withAndroidManifest(config, (mod) => {
        mod.modResults = setNetworkSecurityConfig(mod.modResults)
        return mod
    })
    return withDangerousMod(config, [
        'android',
        (mod) => {
            const dir = path.join(
                mod.modRequest.platformProjectRoot,
                'app/src/main/res/xml'
            )
            fs.mkdirSync(dir, { recursive: true })
            fs.writeFileSync(
                path.join(dir, `${CONFIG_NAME}.xml`),
                NETWORK_SECURITY_CONFIG
            )
            return mod
        },
    ])
}

module.exports = withLocalNetworkCleartext
module.exports.NETWORK_SECURITY_CONFIG = NETWORK_SECURITY_CONFIG
module.exports.setNetworkSecurityConfig = setNetworkSecurityConfig
