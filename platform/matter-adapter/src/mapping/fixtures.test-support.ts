import type { AttributeSnapshot } from '../attributes.ts'
import {
    DEVICE_TYPE_AGGREGATOR,
    DEVICE_TYPE_COLOR_TEMPERATURE_LIGHT,
    DEVICE_TYPE_DIMMABLE_LIGHT,
    DEVICE_TYPE_ON_OFF_PLUG,
    DEVICE_TYPE_ROOT_NODE,
} from './clusters.ts'

export const deviceTypes = (...types: number[]) =>
    types.map((deviceType) => ({ '0': deviceType, '1': 1 }))

export const HARNESS_PLUG: AttributeSnapshot = {
    '0/29/0': [{ deviceType: DEVICE_TYPE_ROOT_NODE, revision: 5 }],
    '0/40/1': 'Nemu Harness',
    '0/40/3': 'Harness Plug',
    '0/40/5': '',
    '1/29/0': [{ deviceType: DEVICE_TYPE_ON_OFF_PLUG, revision: 5 }],
    '1/6/0': false,
    '2/29/0': [{ deviceType: 1296, revision: 1 }],
    '2/144/8': 60_000,
    '2/144/4': 120_100,
    '2/144/5': 500,
    '2/145/1': { energy: 1_500_000 },
}

export const PLUG_WITH_AGGREGATOR_METER: AttributeSnapshot = {
    '0/29/0': deviceTypes(DEVICE_TYPE_ROOT_NODE),
    '0/40/3': 'Smart Plug',
    '1/29/0': deviceTypes(DEVICE_TYPE_AGGREGATOR),
    '1/144/8': 8_000,
    '2/29/0': deviceTypes(DEVICE_TYPE_ON_OFF_PLUG),
    '2/6/0': true,
}

export const BULB: AttributeSnapshot = {
    '0/29/0': deviceTypes(DEVICE_TYPE_ROOT_NODE),
    '0/40/3': 'Bulb A19',
    '1/29/0': deviceTypes(DEVICE_TYPE_DIMMABLE_LIGHT),
    '1/6/0': true,
    '1/8/0': 180,
}

export const HARNESS_LIGHT: AttributeSnapshot = {
    '0/29/0': [{ deviceType: DEVICE_TYPE_ROOT_NODE, revision: 5 }],
    '0/40/1': 'Nemu Harness',
    '0/40/3': 'Harness Light',
    '0/40/5': '',
    '1/29/0': [
        { deviceType: DEVICE_TYPE_COLOR_TEMPERATURE_LIGHT, revision: 4 },
    ],
    '1/6/0': false,
    '1/8/0': 100,
    '1/8/2': 1,
    '1/8/3': 254,
    '1/768/7': 250,
    '1/768/16395': 200,
    '1/768/16396': 400,
}

export const STRIP: AttributeSnapshot = {
    '0/29/0': deviceTypes(DEVICE_TYPE_ROOT_NODE),
    '0/40/1': 'Acme',
    '0/40/3': 'Power Strip S3',
    '0/40/5': 'Kitchen strip',
    '1/29/0': deviceTypes(DEVICE_TYPE_AGGREGATOR),
    '1/144/8': 12_500,
    '1/144/4': 230_100,
    '1/144/5': 54,
    '1/145/1': { '0': 1_234_000 },
    '2/29/0': deviceTypes(DEVICE_TYPE_ON_OFF_PLUG),
    '2/6/0': true,
    '3/29/0': deviceTypes(DEVICE_TYPE_ON_OFF_PLUG),
    '3/6/0': false,
    '4/29/0': deviceTypes(DEVICE_TYPE_ON_OFF_PLUG),
    '4/6/0': false,
}

export const HARNESS_STRIP: AttributeSnapshot = {
    '0/29/0': [{ deviceType: DEVICE_TYPE_ROOT_NODE, revision: 5 }],
    '0/40/1': 'Nemu Harness',
    '0/40/3': 'Harness Strip',
    '0/40/5': '',
    '1/29/0': [{ deviceType: DEVICE_TYPE_ON_OFF_PLUG, revision: 5 }],
    '1/6/0': false,
    '2/29/0': [{ deviceType: DEVICE_TYPE_ON_OFF_PLUG, revision: 5 }],
    '2/6/0': true,
}
