import type {
    HealthTrend,
    ServiceReport,
    ServiceStatus,
    ServiceStatusEvent,
} from '@nemu/protocol'

export function lastUpdatedLabel(readAt: number, now: number): string {
    const minutes = Math.floor((now - readAt) / 60_000)
    return minutes < 1
        ? 'last updated less than a minute ago'
        : `last updated ${minutes} min ago`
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
