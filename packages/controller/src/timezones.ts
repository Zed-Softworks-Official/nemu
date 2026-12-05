import { IANA_TIMEZONES, TIMEZONE_ALIASES } from './timezone-data.ts'

export { IANA_TIMEZONES, TIMEZONE_ALIASES }

const LISTED = new Set(IANA_TIMEZONES)

/** How many matches a search offers at once. */
const SEARCH_LIMIT = 8

/** Lowercase, with `_` and `/` read as spaces, so "new york" finds New_York. */
function words(text: string): string {
    return text.toLowerCase().replace(/[_/]+/g, ' ').trim()
}

/** Each listed timezone with its own name and its older ones, in list order. */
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

/**
 * The listed name for `timezone` when it is an older one (`Asia/Calcutta` is
 * `Asia/Kolkata`), else `timezone` as it is. Browsers and phones can report
 * an old name (NEM-441).
 */
export function currentTimezoneName(timezone: string): string {
    return Object.hasOwn(TIMEZONE_ALIASES, timezone)
        ? (TIMEZONE_ALIASES[timezone] ?? timezone)
        : timezone
}

/** Whether `timezone` is one of the listed names, exactly. */
export function isListedTimezone(timezone: string): boolean {
    return LISTED.has(timezone)
}

/**
 * The listed timezones matching `query` by their name or an older one. Ones
 * with a part of a name starting with it come first, and a timezone's own
 * name ranks ahead of an older one. An empty search offers nothing.
 */
export function searchTimezones(query: string, limit = SEARCH_LIMIT): string[] {
    const wanted = words(query)
    if (wanted === '') return []
    const starts = (name: string) =>
        name.startsWith(wanted) || name.includes(` ${wanted}`)
    const contains = (name: string) => name.includes(wanted)
    // Own name starts, older name starts, own name contains, older contains.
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
