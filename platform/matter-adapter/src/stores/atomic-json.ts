import {
    closeSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    writeSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { Log } from '../log.ts'

export interface Loaded<T> {
    value: T
    writable: boolean
}

export function loadJsonFile<T>(
    path: string,
    parse: (raw: unknown) => T | undefined,
    fallback: () => T,
    log?: Log
): Loaded<T> {
    let text: string
    try {
        text = readFileSync(path, 'utf8')
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
            return { value: fallback(), writable: true }
        log?.warn(
            `failed to read ${path}; preserving it on disk: ${String(error)}`
        )
        return { value: fallback(), writable: false }
    }
    let parsed: T | undefined
    try {
        parsed = parse(JSON.parse(text))
    } catch {
        parsed = undefined
    }
    if (parsed === undefined) {
        log?.warn(`malformed ${path}; preserving it on disk`)
        return { value: fallback(), writable: false }
    }
    return { value: parsed, writable: true }
}

export function writeJsonAtomically(path: string, value: unknown): void {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = join(dirname(path), `.${basename(path)}.tmp`)
    try {
        const fd = openSync(tmp, 'w')
        try {
            writeSync(fd, `${JSON.stringify(value, null, 2)}\n`)
            fsyncSync(fd)
        } finally {
            closeSync(fd)
        }
        renameSync(tmp, path)
    } catch (error) {
        rmSync(tmp, { force: true })
        throw error
    }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}
