import type { AttributeSnapshot, NodeId } from '../attributes.ts'
import {
    ATTR_NODE_LABEL,
    ATTR_ON_OFF,
    ATTR_PRODUCT_NAME,
    ATTR_VENDOR_NAME,
    CLUSTER_BASIC_INFORMATION,
    CLUSTER_ON_OFF,
    DEVICE_TYPE_AGGREGATOR,
    DEVICE_TYPE_ROOT_NODE,
    LIGHT_DEVICE_TYPES,
    PLUG_DEVICE_TYPES,
} from './clusters.ts'
import {
    asText,
    attr,
    deviceTypesOf,
    hasEnergyMeasurement,
    listEndpoints,
} from './snapshot.ts'

export type DeviceKind = 'light' | 'switch' | 'strip'

export interface StripOutlet {
    endpoint: number
    name: string
}

export interface EndpointDevice {
    id: string
    nodeId: NodeId
    endpoint: number
    outlets?: StripOutlet[]
    energyEndpoint?: number
    kind: DeviceKind
    defaultName: string
    model: string
    description: string
}

export function mapNode(
    nodeId: NodeId,
    snapshot: AttributeSnapshot
): EndpointDevice[] {
    const base = baseName(snapshot, nodeId)
    const model = modelOf(snapshot)
    const vendor = vendorOf(snapshot)
    const { functional, energyOnly } = classify(snapshot)
    const strip = (endpoints: number[], energyEndpoint?: number) => {
        const [first] = endpoints
        if (first === undefined) return []
        const device: EndpointDevice = {
            id: nodeId,
            nodeId,
            endpoint: first,
            outlets: outletsOf(endpoints),
            kind: 'strip',
            defaultName: base,
            model,
            description: describe('strip', vendor),
        }
        if (energyEndpoint !== undefined) device.energyEndpoint = energyEndpoint
        return [device]
    }
    const hasLight = functional.some(([, kind]) => kind === 'light')
    const switches = functional
        .filter(([, kind]) => kind === 'switch')
        .map(([endpoint]) => endpoint)
    if (switches.length >= 2 && !hasLight) return strip(switches, energyOnly[0])
    if (energyOnly.length >= 2 && !hasLight) return strip(energyOnly)
    const single = functional.length === 1
    return functional.map(([endpoint, kind], index) => {
        const suffix =
            kind === 'switch' ? `Outlet ${index + 1}` : String(index + 1)
        const device: EndpointDevice = {
            id: single ? nodeId : `${nodeId}:${endpoint}`,
            nodeId,
            endpoint,
            kind,
            defaultName: single ? base : `${base} · ${suffix}`,
            model,
            description: describe(kind, vendor),
        }
        const energyEndpoint = single ? energyOnly[0] : undefined
        if (energyEndpoint !== undefined) device.energyEndpoint = energyEndpoint
        return device
    })
}

export function mapNodeWithFallback(
    nodeId: NodeId,
    snapshot: AttributeSnapshot
): EndpointDevice[] {
    const mapped = mapNode(nodeId, snapshot)
    if (mapped.length > 0) return mapped
    const endpoints = listEndpoints(snapshot)
    const [first] = endpoints
    if (first === undefined) return []
    const kind: DeviceKind = endpoints.length === 1 ? 'switch' : 'strip'
    const device: EndpointDevice = {
        id: nodeId,
        nodeId,
        endpoint: first,
        kind,
        defaultName: baseName(snapshot, nodeId),
        model: modelOf(snapshot),
        description: describe(kind, vendorOf(snapshot)),
    }
    if (kind === 'strip') device.outlets = outletsOf(endpoints)
    return [device]
}

export function collapsedLegacyIds(
    nodeId: NodeId,
    snapshot: AttributeSnapshot
): string[] {
    const mapped = mapNode(nodeId, snapshot)
    if (mapped.length !== 1 || mapped[0]?.id !== nodeId) return []
    const { functional, energyOnly } = classify(snapshot)
    const controlsHaveEnergy = functional.some(([endpoint]) =>
        hasEnergyMeasurement(snapshot, endpoint)
    )
    const energyEndpoint = controlsHaveEnergy ? undefined : energyOnly[0]
    const endpoints = functional.map(([endpoint]) => endpoint)
    if (energyEndpoint !== undefined) endpoints.push(energyEndpoint)
    if (endpoints.length <= 1) return []
    return endpoints.map((endpoint) => `${nodeId}:${endpoint}`)
}

export function deviceCoversEndpoint(
    device: EndpointDevice,
    endpoint: number
): boolean {
    return (
        device.outlets?.some((outlet) => outlet.endpoint === endpoint) ===
            true ||
        device.energyEndpoint === endpoint ||
        device.endpoint === endpoint
    )
}

function outletsOf(endpoints: number[]): StripOutlet[] {
    return endpoints.map((endpoint, index) => ({
        endpoint,
        name: `Outlet ${index + 1}`,
    }))
}

function endpointKind(
    snapshot: AttributeSnapshot,
    endpoint: number
): DeviceKind | undefined {
    const types = deviceTypesOf(snapshot, endpoint)
    const hasOnOff =
        attr(snapshot, endpoint, CLUSTER_ON_OFF, ATTR_ON_OFF) !== undefined
    if (
        types.some(
            (type) =>
                type === DEVICE_TYPE_AGGREGATOR ||
                type === DEVICE_TYPE_ROOT_NODE
        )
    )
        return hasOnOff ? 'switch' : undefined
    if (types.some((type) => LIGHT_DEVICE_TYPES.includes(type))) return 'light'
    if (types.some((type) => PLUG_DEVICE_TYPES.includes(type))) return 'switch'
    return hasOnOff ? 'switch' : undefined
}

function classify(snapshot: AttributeSnapshot): {
    functional: [number, DeviceKind][]
    energyOnly: number[]
} {
    const functional: [number, DeviceKind][] = []
    const energyOnly: number[] = []
    for (const endpoint of listEndpoints(snapshot)) {
        const kind = endpointKind(snapshot, endpoint)
        if (kind) functional.push([endpoint, kind])
        else if (hasEnergyMeasurement(snapshot, endpoint))
            energyOnly.push(endpoint)
    }
    return { functional, energyOnly }
}

function modelOf(snapshot: AttributeSnapshot): string {
    return (
        asText(
            attr(snapshot, 0, CLUSTER_BASIC_INFORMATION, ATTR_PRODUCT_NAME)
        ) || 'Matter device'
    )
}

function vendorOf(snapshot: AttributeSnapshot): string {
    return (
        asText(
            attr(snapshot, 0, CLUSTER_BASIC_INFORMATION, ATTR_VENDOR_NAME)
        ) ?? ''
    )
}

function baseName(snapshot: AttributeSnapshot, nodeId: NodeId): string {
    const label = asText(
        attr(snapshot, 0, CLUSTER_BASIC_INFORMATION, ATTR_NODE_LABEL)
    )
    if (label && !label.includes('\u0000')) return label
    const product = asText(
        attr(snapshot, 0, CLUSTER_BASIC_INFORMATION, ATTR_PRODUCT_NAME)
    )
    return product || `Matter ${nodeId}`
}

function describe(kind: DeviceKind, vendor: string): string {
    const what =
        kind === 'light'
            ? 'Matter light'
            : kind === 'strip'
              ? 'Matter smart strip'
              : 'Matter on/off plug-in unit'
    return vendor ? `${what} (${vendor})` : what
}
