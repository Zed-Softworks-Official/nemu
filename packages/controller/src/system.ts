import {
    ApiError,
    type LoggedService,
    loggedServiceSchema,
    type Reading,
    type ReadingLevel,
    type ReleaseChannel,
    type ServiceReport,
    type ServiceStatus,
    serviceLogErrorCode,
    type ZigbeeCoordinator,
} from '@nemu/protocol'

export const levelLabel: Record<ReadingLevel, string> = {
    ok: 'OK',
    warning: 'Warning',
    critical: 'Critical',
    unavailable: 'Unavailable',
}

export const releaseChannelLabel: Record<ReleaseChannel, string> = {
    stable: 'Stable',
    canary: 'Canary',
}

export const serviceStatusLabel: Record<ServiceStatus, string> = {
    up: 'Up',
    degraded: 'Degraded',
    down: 'Down',
}

export type TrustworthyTimeFact = {
    value: string
    level: 'ok' | 'warning'
    note: string | null
}

export function trustworthyTimeFact(trustworthy: boolean): TrustworthyTimeFact {
    return trustworthy
        ? { value: 'Synchronized', level: 'ok', note: null }
        : {
              value: 'Not synchronized',
              level: 'warning',
              note: 'Time-based Automations are paused until the Controller clock synchronizes.',
          }
}

export function replacedNotice(replaced: boolean): string | null {
    return replaced
        ? 'This Controller was replaced: its Home was restored onto another Controller, so it no longer reaches Nemu’s cloud.'
        : null
}

const ZIGBEE_COORDINATOR_NOTES: Record<ZigbeeCoordinator, string> = {
    found: 'The Zigbee coordinator is plugged in, but the Zigbee service is down.',
    notFound:
        'No Zigbee coordinator found. Plug it into the Controller and Nemu sets it up within a minute or two.',
    unclear:
        'Nemu can’t tell which USB device is the Zigbee coordinator. Unplug them all, wait two minutes, then plug in only the coordinator.',
}

export function zigbeeCoordinatorNote(
    { service, status }: Pick<ServiceReport, 'service' | 'status'>,
    coordinator: ZigbeeCoordinator | null
): string | null {
    return service === 'zigbee' && status === 'down' && coordinator
        ? ZIGBEE_COORDINATOR_NOTES[coordinator]
        : null
}

const SERVICE_LABELS: Record<string, string> = {
    core: 'Core',
    postgresql: 'PostgreSQL',
    mqttBroker: 'MQTT broker',
    zigbee: 'Zigbee',
    matter: 'Matter adapter',
    wifi: 'Wi-Fi adapter',
    updater: 'Updater',
    archiver: 'Archiver',
    relayLink: 'Relay link',
    convexLink: 'Convex link',
}

export function hasServiceLog(service: string): service is LoggedService {
    return loggedServiceSchema.safeParse(service).success
}

export const SERVICE_LOG_MAX_LINES = 2_000

export type ServiceLogFailure =
    | 'ownerRequired'
    | 'logReaderUnavailable'
    | 'tailLimitReached'
    | 'tailNeedsLan'
    | 'unreadable'

export function serviceLogFailureOf(error: unknown): ServiceLogFailure {
    if (!(error instanceof ApiError)) return 'unreadable'
    switch (error.code) {
        case serviceLogErrorCode.ownerRequired:
            return 'ownerRequired'
        case serviceLogErrorCode.logReaderUnavailable:
            return 'logReaderUnavailable'
        case serviceLogErrorCode.tailLimitReached:
            return 'tailLimitReached'
        case serviceLogErrorCode.tailNeedsLan:
            return 'tailNeedsLan'
        default:
            return 'unreadable'
    }
}

export function serviceLabel(service: string): string {
    const known = SERVICE_LABELS[service]
    if (known) return known
    const words = service.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    return words.charAt(0).toUpperCase() + words.slice(1)
}

export function formatReading(reading: Reading): string | null {
    return reading.value === null
        ? null
        : formatValue(reading.value, reading.unit)
}

export function formatUsage(used: Reading, total: Reading): string | null {
    const usedText = formatReading(used)
    if (usedText === null) return null
    const totalText = formatReading(total)
    return totalText === null ? usedText : `${usedText} of ${totalText}`
}

export function formatValue(value: number, unit: Reading['unit']): string {
    switch (unit) {
        case 'percent':
            return `${oneDecimal(value)}%`
        case 'celsius':
            return `${oneDecimal(value)} °C`
        case 'bytes':
            return formatBytes(value)
        case 'seconds':
            return formatDuration(value)
        default: {
            const _exhaustive: never = unit
            return _exhaustive
        }
    }
}

export function formatSince(since: string, now: number): string {
    return formatDuration(Math.max(0, (now - Date.parse(since)) / 1000))
}

export function formatReadingAge(readAt: number, now: number): string {
    const seconds = (now - readAt) / 1000
    return seconds < 60
        ? 'less than a minute ago'
        : `${formatDuration(seconds)} ago`
}

export function formatDuration(seconds: number): string {
    const minutes = Math.floor(seconds / 60)
    if (minutes < 1) return 'under a minute'
    const days = Math.floor(minutes / 1440)
    const hours = Math.floor((minutes % 1440) / 60)
    const rest = minutes % 60
    if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`
    if (hours > 0) return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`
    return `${rest} min`
}

function oneDecimal(value: number): string {
    return new Intl.NumberFormat('en', { maximumFractionDigits: 1 }).format(
        value
    )
}

function formatBytes(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let value = bytes
    let unit = 0
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
    }
    return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`
}
