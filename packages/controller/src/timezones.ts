import { IANA_TIMEZONES, TIMEZONE_ALIASES } from './timezone-data.ts'

export { IANA_TIMEZONES, TIMEZONE_ALIASES }

const LISTED = new Set(IANA_TIMEZONES)

const SEARCH_LIMIT = 8

function words(text: string): string {
    return text.toLowerCase().replace(/[_/]+/g, ' ').trim()
}

const SEARCHABLE: readonly {
    timezone: string
    name: string
    aliases: string[]
}[] = (() => {
    const aliases = new Map<string, string[]>()
    for (const [alias, timezone] of Object.entries(TIMEZONE_ALIASES)) {
        aliases.set(timezone, [...(aliases.get(timezone) ?? []), words(alias)])
    }
    return IANA_TIMEZONES.map((timezone) => ({
        timezone,
        name: words(timezone),
        aliases: aliases.get(timezone) ?? [],
    }))
})()

export function currentTimezoneName(timezone: string): string {
    return Object.hasOwn(TIMEZONE_ALIASES, timezone)
        ? (TIMEZONE_ALIASES[timezone] ?? timezone)
        : timezone
}

export function isListedTimezone(timezone: string): boolean {
    return LISTED.has(timezone)
}

export function searchTimezones(query: string, limit = SEARCH_LIMIT): string[] {
    const wanted = words(query)
    if (wanted === '') return []
    const starts = (name: string) =>
        name.startsWith(wanted) || name.includes(` ${wanted}`)
    const contains = (name: string) => name.includes(wanted)
    const ranked: string[][] = [[], [], [], []]
    for (const { timezone, name, aliases } of SEARCHABLE) {
        const rank = starts(name)
            ? 0
            : aliases.some(starts)
              ? 1
              : contains(name)
                ? 2
                : aliases.some(contains)
                  ? 3
                  : null
        if (rank !== null) ranked[rank]?.push(timezone)
    }
    return ranked.flat().slice(0, limit)
}
