export interface RawMessage {
    topic: string
    payload: string
}

export type NodeNames = Readonly<Record<string, string>>

export type StepRecord = Record<string, unknown[]>

const ID_FIELDS = new Set(['external_id', 'ieee_address', 'externalId'])
const RESPONSE_ID_FIELDS = new Set([...ID_FIELDS, 'id'])
const TIME_FIELDS = new Set(['observedAt'])
const OPAQUE_FIELDS = new Set(['observationId'])

export function isRecordedTopic(topic: string, payload: string): boolean {
    if (topic === 'bridge/devices') return true
    if (topic.startsWith('bridge/response/')) return true
    if (topic === 'bridge/event') return eventType(payload) === 'command_failed'
    if (topic.startsWith('bridge/')) return false
    const parts = topic.split('/')
    if (parts.length === 1) return true
    if (parts.length !== 2) return false
    return ['availability', 'capabilities', 'observations'].includes(
        parts[1] ?? ''
    )
}

function eventType(payload: string): unknown {
    try {
        return (JSON.parse(payload) as { type?: unknown }).type
    } catch {
        return undefined
    }
}

export function renameNodeId(value: string, names: NodeNames): string {
    const match = /^(\d+)(?=$|[:#/])/.exec(value)
    if (!match) return value
    const name = names[match[1] ?? '']
    return name === undefined
        ? value
        : `<${name}>${value.slice(match[0].length)}`
}

function normaliseValue(
    value: unknown,
    names: NodeNames,
    idFields: ReadonlySet<string>,
    key?: string
): unknown {
    if (typeof value === 'string') {
        if (key !== undefined && TIME_FIELDS.has(key)) return '<timestamp>'
        if (key !== undefined && OPAQUE_FIELDS.has(key)) return `<${key}>`
        if (key !== undefined && idFields.has(key))
            return renameNodeId(value, names)
        return value
    }
    if (Array.isArray(value))
        return value.map((item) => normaliseValue(item, names, idFields))
    if (value !== null && typeof value === 'object') {
        const out: Record<string, unknown> = {}
        for (const field of Object.keys(value).sort()) {
            out[field] = normaliseValue(
                (value as Record<string, unknown>)[field],
                names,
                idFields,
                field
            )
        }
        return out
    }
    return value
}

export function normalisePayload(
    topic: string,
    payload: string,
    names: NodeNames
): unknown {
    if (payload === '') return null
    let parsed: unknown
    try {
        parsed = JSON.parse(payload)
    } catch {
        return { unparsed: payload }
    }
    const idFields = topic.startsWith('bridge/response/')
        ? RESPONSE_ID_FIELDS
        : ID_FIELDS
    const normalised = normaliseValue(parsed, names, idFields)
    if (topic === 'bridge/devices' && Array.isArray(normalised)) {
        return [...normalised].sort((a, b) =>
            sortKey(a).localeCompare(sortKey(b))
        )
    }
    return normalised
}

function sortKey(device: unknown): string {
    const id = (device as { external_id?: unknown } | null)?.external_id
    return typeof id === 'string' ? id : JSON.stringify(device)
}

function isRetained(topic: string): boolean {
    return !topic.startsWith('bridge/response/') && topic !== 'bridge/event'
}

export function normaliseStep(
    messages: readonly RawMessage[],
    names: NodeNames
): StepRecord {
    const byTopic = new Map<string, unknown[]>()
    for (const message of messages) {
        if (!isRecordedTopic(message.topic, message.payload)) continue
        const topic = renameNodeId(message.topic, names)
        const value = normalisePayload(message.topic, message.payload, names)
        const values = isRetained(message.topic)
            ? []
            : (byTopic.get(topic) ?? [])
        values.push(value)
        byTopic.set(topic, values)
    }
    const record: StepRecord = {}
    for (const topic of [...byTopic.keys()].sort()) {
        record[topic] = byTopic.get(topic) ?? []
    }
    return record
}
