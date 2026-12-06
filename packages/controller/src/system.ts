/**
 * How every Control surface shows a System status reading, so the dashboard
 * and mobile word and colour the same reading the same way. Each surface maps
 * a level to its own styles.
 */
import {
    ApiError,
    type LoggedService,
    loggedServiceSchema,
    type Reading,
    type ReadingLevel,
    type ReleaseChannel,
    type ServiceStatus,
    serviceLogErrorCode,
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

/** The Controller clock's Trustworthy time (ADR-0048), as a System status fact. */
export type TrustworthyTimeFact = {
    value: string
    level: 'ok' | 'warning'
    /** What it means for the Home, when it needs saying. */
    note: string | null
}

/** How every surface words Trustworthy time; `null` for a Controller that predates it. */
export function trustworthyTimeFact(
    trustworthy: boolean | undefined
): TrustworthyTimeFact | null {
    if (trustworthy === undefined) return null
    return trustworthy
        ? { value: 'Synchronized', level: 'ok', note: null }
        : {
              value: 'Not synchronized',
              level: 'warning',
              note: 'Time-based Automations are paused until the Controller clock synchronizes.',
          }
}

/**
 * What every surface says when a restore retired this Controller (NEM-480),
 * or `null` when it hasn't, or the Controller predates saying so.
 */
export function replacedNotice(replaced: boolean | undefined): string | null {
    return replaced
        ? 'This Controller was replaced: its Home was restored onto another Controller, so it no longer reaches Nemu’s cloud.'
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

/** Whether the service runs as a process, so has a Service log. */
export function hasServiceLog(service: string): service is LoggedService {
    return loggedServiceSchema.safeParse(service).success
}

/** The most lines a Service log view keeps while tailing; older ones drop off. */
export const SERVICE_LOG_MAX_LINES = 2_000

/** Why a Service log couldn't be shown, as each surface words it. */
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

/** A service this client doesn't know yet still shows, under its own name. */
export function serviceLabel(service: string): string {
    const known = SERVICE_LABELS[service]
    if (known) return known
    const words = service.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    return words.charAt(0).toUpperCase() + words.slice(1)
}

/** The reading as text, or null when the Controller could not measure it. */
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

/** How long since `since`, an instant the protocol schema checked. */
export function formatSince(since: string, now: number): string {
    return formatDuration(Math.max(0, (now - Date.parse(since)) / 1000))
}

/** How old readings taken at `readAt` are, as "3 min ago". */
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
