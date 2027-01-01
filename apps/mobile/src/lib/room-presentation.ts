import { countDevices } from '@nemu/protocol'

export function roomDeletedNotice(
    roomName: string,
    count: number,
    destinationName: string
): string {
    if (count === 0) return `Deleted ${roomName}.`
    return `Deleted ${roomName}. ${countDevices(count)} moved to ${destinationName}.`
}
