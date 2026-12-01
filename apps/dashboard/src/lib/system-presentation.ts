import type { Reading, ReadingLevel } from '@nemu/protocol'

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
    if (reading.value === null) return null
    switch (reading.unit) {
        case 'percent':
            return `${oneDecimal(reading.value)}%`
        case 'celsius':
            return `${oneDecimal(reading.value)} °C`
        case 'bytes':
            return formatBytes(reading.value)
        case 'seconds':
            return formatDuration(reading.value)
        default: {
            const _exhaustive: never = reading.unit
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
