import { join } from 'node:path'
import type { Log } from '../log.ts'
import { isRecord, loadJsonFile, writeJsonAtomically } from './atomic-json.ts'

export const NAMES_FILE = 'names.json'

export class NameStore {
    #names: Map<string, string>

    private constructor(
        private readonly path: string | undefined,
        names: Map<string, string>,
        private readonly writable: boolean,
        private readonly log?: Log
    ) {
        this.#names = names
    }

    static load(dataDir: string, log?: Log): NameStore {
        const path = join(dataDir, NAMES_FILE)
        const loaded = loadJsonFile(path, parseNames, () => new Map(), log)
        return new NameStore(path, loaded.value, loaded.writable, log)
    }

    static inMemory(): NameStore {
        return new NameStore(undefined, new Map(), false)
    }

    get(id: string): string | undefined {
        return this.#names.get(id)
    }

    set(id: string, name: string): void {
        this.#names.set(id, name)
        this.#persist()
    }

    retainOnly(keep: ReadonlySet<string>): void {
        let changed = false
        for (const id of [...this.#names.keys()]) {
            if (keep.has(id)) continue
            this.#names.delete(id)
            changed = true
        }
        if (changed) this.#persist()
    }

    #persist(): void {
        if (!this.writable || !this.path) return
        try {
            writeJsonAtomically(this.path, {
                names: Object.fromEntries(this.#names),
            })
        } catch (error) {
            this.log?.warn(`failed to write the name store: ${String(error)}`)
        }
    }
}

function parseNames(value: unknown): Map<string, string> | undefined {
    if (!isRecord(value)) return undefined
    const names = value.names ?? {}
    if (!isRecord(names)) return undefined
    const out = new Map<string, string>()
    for (const [id, name] of Object.entries(names)) {
        if (typeof name === 'string') out.set(id, name)
    }
    return out
}
