import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { configFromEnv } from './config.ts'

describe('adapter configuration', () => {
    it('reads the same environment variables as the Rust adapter', () => {
        const config = configFromEnv({
            MQTT_HOST: 'broker',
            MQTT_PORT: '1884',
            MQTT_BASE_TOPIC: 'matter-test',
            MQTT_CLIENT_ID: 'nemu-matter-test',
            MQTT_USERNAME: 'nemu-matter',
            MQTT_PASSWORD: 's3cret',
            MATTER_DATA_DIR: '/var/nemu/matter',
            MATTER_PAA_DIR: '/roots/paa',
            MATTER_CD_DIR: '/roots/cd',
        })
        assert.deepEqual(config, {
            mqttHost: 'broker',
            mqttPort: 1884,
            mqttBaseTopic: 'matter-test',
            mqttClientId: 'nemu-matter-test',
            mqttLogin: { username: 'nemu-matter', password: 's3cret' },
            dataDir: '/var/nemu/matter',
            paaDir: '/roots/paa',
            cdDir: '/roots/cd',
            allowTestCertificates: false,
        })
    })

    it('defaults like the Rust adapter', () => {
        assert.deepEqual(configFromEnv({}), {
            mqttHost: '127.0.0.1',
            mqttPort: 1883,
            mqttBaseTopic: 'matter',
            mqttClientId: 'nemu-matter',
            mqttLogin: undefined,
            dataDir: '/data',
            paaDir: '/data/paa-roots',
            cdDir: '/data/cd-roots',
            allowTestCertificates: false,
        })
    })

    it('keeps test certificates off unless MATTER_ALLOW_EXAMPLE_ROOTS is set', () => {
        for (const value of ['1', 'true', 'YES', 'on']) {
            assert.equal(
                configFromEnv({ MATTER_ALLOW_EXAMPLE_ROOTS: value })
                    .allowTestCertificates,
                true,
                value
            )
        }
        for (const value of ['', '0', 'false', 'off', 'nope']) {
            assert.equal(
                configFromEnv({ MATTER_ALLOW_EXAMPLE_ROOTS: value })
                    .allowTestCertificates,
                false,
                value
            )
        }
    })

    it('logs in anonymously unless both MQTT_USERNAME and MQTT_PASSWORD are set', () => {
        for (const env of [
            { MQTT_USERNAME: 'nemu-matter' },
            { MQTT_PASSWORD: 's3cret' },
            { MQTT_USERNAME: '', MQTT_PASSWORD: 's3cret' },
            { MQTT_USERNAME: 'nemu-matter', MQTT_PASSWORD: '' },
        ]) {
            assert.equal(
                configFromEnv(env).mqttLogin,
                undefined,
                JSON.stringify(env)
            )
        }
    })

    it('falls back to the default port when MQTT_PORT is not a port', () => {
        assert.equal(configFromEnv({ MQTT_PORT: 'eighteen' }).mqttPort, 1883)
        assert.equal(configFromEnv({ MQTT_PORT: '70000' }).mqttPort, 1883)
    })
})
