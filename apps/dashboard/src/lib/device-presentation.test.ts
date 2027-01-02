import type { CapabilityCurrentState, Device } from '@nemu/protocol'
import { expect, it } from 'vitest'
import { presentDevice } from './device-presentation'

const STRIP: Device = {
    id: 'strip',
    name: 'Strip',
    type: 'strip',
    protocol: 'matter',
    externalId: '7',
    online: true,
    state: { outlets: [{ id: '1', name: 'Kettle', state: 'ON' }] },
}

function measured(
    kind: CapabilityCurrentState['kind'],
    value: number,
    componentId?: string
): CapabilityCurrentState {
    return {
        capabilityId: `${kind}-${componentId}`,
        device: { protocol: 'matter', externalId: '7' },
        physicalScope: componentId
            ? { kind: 'component', componentId }
            : { kind: 'device' },
        kind,
        value: { value, scale: 0 },
        availability: { status: 'available' },
        revision: 1,
    } as CapabilityCurrentState
}

it('gives a Device and each outlet its own meter, with energy in kWh', () => {
    expect(
        presentDevice(STRIP, [
            measured('power', 40),
            measured('importedEnergy', 1500),
            measured('power', 12, '1'),
        ])
    ).toMatchObject({
        category: 'outlet',
        power: 40,
        energy: 1.5,
        outlets: [{ name: 'Kettle', power: 12, energy: undefined }],
    })
})

it('shows no figure rather than choosing between two meters', () => {
    expect(
        presentDevice(STRIP, [measured('power', 40), measured('power', 41)])
            .power
    ).toBeUndefined()
})
