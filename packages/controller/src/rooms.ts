import type { Room } from '@nemu/protocol'

export function sortRooms(rooms: readonly Room[]): Room[] {
    return [...rooms].sort(
        (a, b) =>
            (a.sortOrder ?? Number.MAX_SAFE_INTEGER) -
                (b.sortOrder ?? Number.MAX_SAFE_INTEGER) ||
            a.name.localeCompare(b.name)
    )
}
