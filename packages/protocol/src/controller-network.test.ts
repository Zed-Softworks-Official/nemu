import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { controllerNetworkSchema } from './controller-network.ts'
import {
    controllerReplySchema,
    controllerRequestSchema,
    LOCAL_LINK_ONLY_REQUESTS,
} from './controller-request.ts'

describe('The Controller network', () => {
    it('is read anywhere and changed only on a Local link', () => {
        for (const [request, localLinkOnly] of [
            [{ type: 'getControllerNetwork' }, false],
            [{ type: 'listControllerWifiNetworks' }, true],
            [
                {
                    type: 'joinControllerWifi',
                    ssid: 'Hearth',
                    password: 'warm-embers',
                },
                true,
            ],
            [{ type: 'confirmControllerWifi', changeId: 'change-1' }, true],
            [{ type: 'forgetControllerWifi' }, true],
        ] as const) {
            assert.deepEqual(controllerRequestSchema.parse(request), request)
            assert.equal(
                LOCAL_LINK_ONLY_REQUESTS.has(request.type),
                localLinkOnly,
                request.type
            )
        }
    })

    it('comes back with a join on trial', () => {
        const reply = {
            type: 'controllerNetwork',
            network: {
                available: true,
                connections: [
                    {
                        kind: 'ethernet',
                        interface: 'end0',
                        connected: true,
                        addresses: ['192.168.1.20'],
                    },
                    {
                        kind: 'wifi',
                        interface: 'wlan0',
                        connected: false,
                        addresses: [],
                        ssid: null,
                        signal: null,
                    },
                ],
                savedWifi: null,
                change: {
                    id: 'change-1',
                    ssid: 'Hearth',
                    step: 'awaitingConfirmation',
                    secondsLeft: 42,
                },
                lastChange: null,
            },
        }
        assert.deepEqual(controllerReplySchema.parse(reply), reply)
    })

    it('shows a failure it does not know as unknown', () => {
        const network = controllerNetworkSchema.parse({
            available: true,
            connections: [],
            savedWifi: null,
            change: null,
            lastChange: {
                id: 'change-1',
                ssid: 'Hearth',
                outcome: 'rolledBack',
                reason: 'solarFlare',
            },
        })
        assert.ok(
            network.available &&
                network.lastChange?.outcome === 'rolledBack' &&
                network.lastChange.reason === 'unknown'
        )
    })
})
