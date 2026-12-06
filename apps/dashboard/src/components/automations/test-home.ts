import { FakeController } from '@nemu/controller/testing'
import type { AutomationInput, Device, StateField } from '@nemu/protocol'
import { DASHBOARD_ACCESS_CLIENT_ID } from '~/test/render-with-controller'

export const PORCH_LIGHT_ID = '00000000-0000-4000-8000-000000000001'
export const FRONT_DOOR_ID = '00000000-0000-4000-8000-000000000002'
export const HEATER_PLUG_ID = '00000000-0000-4000-8000-000000000003'
export const STRIP_ID = '00000000-0000-4000-8000-000000000004'

const PORCH_LIGHT: Device = {
    id: PORCH_LIGHT_ID,
    name: 'Porch Light',
    type: 'light',
    protocol: 'zigbee',
    online: true,
    state: { state: 'OFF', brightness: 0 },
}

const FRONT_DOOR: Device = {
    id: FRONT_DOOR_ID,
    name: 'Front Door',
    type: 'sensor',
    protocol: 'zigbee',
    online: true,
    state: { contact: true },
}

const HEATER_PLUG: Device = {
    id: HEATER_PLUG_ID,
    name: 'Heater Plug',
    type: 'switch',
    protocol: 'zigbee',
    online: true,
    state: { state: 'ON', power: 40 },
}

const STRIP: Device = {
    id: STRIP_ID,
    name: 'Desk Strip',
    type: 'strip',
    protocol: 'zigbee',
    online: true,
    state: {},
}

const ON_OFF: StateField['value'] = { kind: 'enum', values: ['ON', 'OFF'] }

/** What each Device reports and accepts, as Core describes it. */
const STATE_FIELDS: Record<string, StateField[]> = {
    [PORCH_LIGHT_ID]: [
        { name: 'state', observable: true, settable: true, value: ON_OFF },
        {
            name: 'brightness',
            observable: true,
            settable: true,
            value: { kind: 'numeric', range: { min: 0, max: 254 } },
        },
    ],
    [FRONT_DOOR_ID]: [
        {
            name: 'contact',
            observable: true,
            settable: false,
            value: { kind: 'boolean' },
        },
    ],
    [HEATER_PLUG_ID]: [
        { name: 'state', observable: true, settable: true, value: ON_OFF },
        {
            name: 'power',
            observable: true,
            settable: false,
            value: { kind: 'numeric', unit: 'W' },
        },
    ],
    [STRIP_ID]: [
        { name: 'state', observable: false, settable: true, value: ON_OFF },
        { name: 'outlet_1', observable: true, settable: true, value: ON_OFF },
        { name: 'outlet_2', observable: true, settable: true, value: ON_OFF },
    ],
}

/**
 * A Home with a light, a door sensor, a metered plug and a power strip, its
 * timezone set to Europe/London and no location, reached over a Local link
 * or the Relay.
 */
export function automationHome(
    options: {
        lanReachable?: boolean
        features?: string[]
        timezone?: string | null
    } = {}
): FakeController {
    const controller = new FakeController({
        controllerId: 'lake',
        acceptedAccessClients: [DASHBOARD_ACCESS_CLIENT_ID],
        lanReachable: options.lanReachable ?? true,
        role: 'member',
        devices: [PORCH_LIGHT, FRONT_DOOR, HEATER_PLUG, STRIP].map((device) =>
            structuredClone(device)
        ),
        ...(options.features ? { features: options.features } : {}),
    })
    controller.automations.timezone =
        options.timezone === undefined ? 'Europe/London' : options.timezone
    for (const [deviceId, fields] of Object.entries(STATE_FIELDS)) {
        controller.automations.stateFields.set(deviceId, fields)
    }
    return controller
}

/** "Porch light at sunset-ish": 07:00 on weekdays, turns the porch light on. */
export const MORNING_LIGHT: AutomationInput = {
    name: 'Morning light',
    enabled: true,
    triggers: [
        {
            kind: 'time',
            time: '07:00',
            weekdays: ['mon', 'tue', 'wed', 'thu', 'fri'],
        },
    ],
    conditions: [],
    actions: [{ deviceId: PORCH_LIGHT_ID, payload: { state: 'ON' } }],
}

/** Turns the heater off when the front door opens. */
export const DOOR_OPEN: AutomationInput = {
    name: 'Door opens',
    enabled: false,
    triggers: [
        {
            kind: 'state',
            deviceId: FRONT_DOOR_ID,
            field: 'contact',
            match: { kind: 'equals', value: false },
            holdMinutes: 10,
        },
    ],
    conditions: [],
    actions: [{ deviceId: HEATER_PLUG_ID, payload: { state: 'OFF' } }],
}
