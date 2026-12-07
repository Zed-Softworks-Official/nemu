import type { AttributeSnapshot, NodeId } from '../attributes.ts'
import { type EndpointDevice, mapNodeWithFallback } from './node.ts'

export function placeholderDevice(nodeId: NodeId): EndpointDevice {
    return {
        id: nodeId,
        nodeId,
        endpoint: 1,
        kind: 'switch',
        defaultName: `Matter ${nodeId}`,
        model: 'Matter device',
        description: 'Matter device',
    }
}

export function isPlaceholder(device: EndpointDevice): boolean {
    return (
        JSON.stringify(device) ===
        JSON.stringify(placeholderDevice(device.nodeId))
    )
}

export function mapNodeOrPlaceholder(
    nodeId: NodeId,
    snapshot: AttributeSnapshot
): EndpointDevice[] {
    const devices = mapNodeWithFallback(nodeId, snapshot)
    return devices.length > 0 ? devices : [placeholderDevice(nodeId)]
}
