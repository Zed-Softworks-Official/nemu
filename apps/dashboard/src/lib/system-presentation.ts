import type {
    HealthTrend,
    Reading,
    ReadingLevel,
    ServiceReport,
    ServiceStatus,
    ServiceStatusEvent,
} from '@nemu/protocol'

const SERVICE_LABELS: Record<string, string> = {
    core: 'Core',
    postgresql: 'PostgreSQL',
    mqttBroker: 'MQTT broker',
    zigbee: 'Zigbee',
    matter: 'Matter adapter',
    wifi: 'Wi-Fi adapter',
    updater: 'Updater',
    relayLink: 'Relay link',
    convexLink: 'Convex link',
}

export function serviceLabel(service: string): string {
    const known = SERVICE_LABELS[service]
    if (known) return known
    const words = service.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    return words.charAt(0).toUpperCase() + words.slice(1)
}

export const levelLabel: Record<ReadingLevel, string> = {
    ok: 'OK',
    warning: 'Warning',
    critical: 'Critical',
    unavailable: 'Unavailable',
}

/** The reading as text, or null when the Controller could not measure it. */
export function formatReading(reading: Reading): string | null {
    return reading.value === null
        ? null
        : formatValue(reading.value, reading.unit)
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

export function formatUsage(used: Reading, total: Reading): string | null {
    const usedText = formatReading(used)
    if (usedText === null) return null
    const totalText = formatReading(total)
    return totalText === null ? usedText : `${usedText} of ${totalText}`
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

export function lastUpdatedLabel(readAt: number, now: number): string {
    const minutes = Math.floor((now - readAt) / 60_000)
    return minutes < 1
        ? 'last updated less than a minute ago'
        : `last updated ${minutes} min ago`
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

export const HEALTH_TREND_WINDOW_MS = 24 * 60 * 60_000

export type TimelineStatus = ServiceStatus | 'unknown'

export type TimelineSegment = {
    status: TimelineStatus
    start: number
    end: number
}

export type ServiceTimeline = {
    service: string
    segments: TimelineSegment[]
}

/** The newest instant in the trend, for reading only newer points. */
export function healthTrendCursor(trend: HealthTrend): string | undefined {
    let newest: string | undefined
    for (const { at } of [...trend.samples, ...trend.events]) {
        if (newest === undefined || Date.parse(at) > Date.parse(newest)) {
            newest = at
        }
    }
    return newest
}

/**
 * Appends newer points and drops what has left the 24-hour window, keeping
 * each service's latest earlier event so its status at the window's start
 * stays known.
 */
export function appendHealthTrend(
    current: HealthTrend,
    newer: HealthTrend,
    now: number
): HealthTrend {
    const windowStart = now - HEALTH_TREND_WINDOW_MS
    const events = [...current.events, ...newer.events].sort(byInstant)
    const latestBeforeWindow = new Map<string, ServiceStatusEvent>()
    for (const event of events) {
        if (Date.parse(event.at) < windowStart) {
            latestBeforeWindow.set(event.service, event)
        }
    }
    return {
        samples: [...current.samples, ...newer.samples].filter(
            ({ at }) => Date.parse(at) >= windowStart
        ),
        events: events.filter(
            (event) =>
                Date.parse(event.at) >= windowStart ||
                latestBeforeWindow.get(event.service) === event
        ),
    }
}

/**
 * Each service's status over the 24 hours before `now`. A service with no
 * event holds its current status for the whole window; time before a
 * service's first event is unknown.
 */
export function serviceTimelines(
    events: ServiceStatusEvent[],
    current: ServiceReport[],
    now: number
): ServiceTimeline[] {
    const windowStart = now - HEALTH_TREND_WINDOW_MS
    const byService = new Map<string, ServiceStatusEvent[]>(
        current.map(({ service }) => [service, []])
    )
    for (const event of [...events].sort(byInstant)) {
        byService.set(event.service, [
            ...(byService.get(event.service) ?? []),
            event,
        ])
    }
    const currentStatus = new Map(
        current.map(({ service, status }) => [service, status])
    )
    return [...byService].map(([service, serviceEvents]) => {
        const changes = serviceEvents.map((event) => ({
            status: event.status,
            at: Math.max(windowStart, Date.parse(event.at)),
        }))
        const first = changes[0]
        if (first === undefined) {
            return {
                service,
                segments: [
                    {
                        status: currentStatus.get(service) ?? 'unknown',
                        start: windowStart,
                        end: now,
                    },
                ],
            }
        }
        const segments: TimelineSegment[] =
            first.at > windowStart
                ? [{ status: 'unknown', start: windowStart, end: first.at }]
                : []
        changes.forEach((change, index) => {
            const end = Math.min(now, changes[index + 1]?.at ?? now)
            if (end > change.at) {
                segments.push({ status: change.status, start: change.at, end })
            }
        })
        return { service, segments }
    })
}

function byInstant(a: { at: string }, b: { at: string }): number {
    return Date.parse(a.at) - Date.parse(b.at)
}
